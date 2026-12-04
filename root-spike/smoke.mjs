import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const root = import.meta.dirname;
assert.equal(realpathSync(process.cwd()), root, "Run this from root-spike");
assert.ok(process.argv[2], "Pass the path to the installed Pi CLI");
const sdkDir = resolve(dirname(realpathSync(process.argv[2])), "../..");
const importFile = (path) => import(pathToFileURL(path).href);

test("Pi 1.7.0 SDK: foreground receipt and branch-local task delivery", { timeout: 10000 }, async (t) => {
  const scratch = mkdtempSync(join(root, ".pi-smoke-"));
  let cleanupSession;
  try {
    process.env.PI_CODING_AGENT_DIR = scratch;
    process.env.TMPDIR = scratch;
    process.env.PI_OFFLINE = "1";
    process.env.JITI_FS_CACHE = "0";
    const sdkPackage = join(sdkDir, "package.json");
    const require = createRequire(sdkPackage);
    assert.equal(require(sdkPackage).name, "@earendil-works/pi-coding-agent");
    assert.equal(require(sdkPackage).version, "1.7.0");
    const aiDir = require.resolve.paths("@earendil-works/pi-ai")
      .map((path) => join(path, "@earendil-works/pi-ai"))
      .find((path) => existsSync(join(path, "package.json")));
    assert.ok(aiDir, "Pi's installed pi-ai dependency was not found");
    assert.equal(require(join(aiDir, "package.json")).version, "1.7.0");
    const { fauxProvider, fauxAssistantMessage, fauxToolCall } =
      await importFile(join(aiDir, "dist/providers/faux.js"));
    const { createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
      await importFile(join(sdkDir, "dist/index.js"));

    const provider = fauxProvider();
    const bus = createEventBus();
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const modelRuntime = await ModelRuntime.create({ modelsPath: null, authPath: join(scratch, "auth.json"), refreshOnCreate: false });
    const loader = new DefaultResourceLoader({
      cwd: scratch, agentDir: scratch, eventBus: bus, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [join(root, "root-extension.ts")],
      extensionFactories: [{ name: "scripted-provider", factory: (pi) => pi.registerProvider(provider.provider) }],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const history = SessionManager.inMemory(scratch);
    const { session } = await createAgentSession({
      cwd: scratch, agentDir: scratch, resourceLoader: loader, settingsManager: settings,
      sessionManager: history, modelRuntime, model: provider.getModel(), noTools: true,
    });
    cleanupSession = () => session.dispose();
    const extensionErrors = [];
    await session.bindExtensions({ onError: (error) => extensionErrors.push(error) });
    assert.deepEqual(session.getActiveToolNames(), ["spike_submit"]);
    assert.equal(modelRuntime.getRegisteredNativeProvider(provider.provider.id), provider.provider);

    const calls = [];
    const started = [];
    bus.on("root-spike:submit", ({ handle }) => started.push(handle));
    const text = (message) => typeof message.content === "string" ? message.content :
      message.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
    const reply = (response) => (context) => {
      calls.push(context.messages.map((message) => ({ role: message.role, text: text(message) })));
      return response;
    };
    const say = (value) => reply(fauxAssistantMessage(value));
    const start = (terminate) => reply(fauxAssistantMessage(fauxToolCall("spike_submit", { task: "sample", terminate })));
    const entries = (type) => history.getEntries().filter((entry) => entry.customType === type);
    const results = () => entries("root-spike:result");
    const progress = (handle, value) => bus.emit("root-spike:progress-update", { ...handle, text: value });
    const finish = (handle, value) => bus.emit("root-spike:finished", { ...handle, text: value });
    const drain = async () => { await setImmediate(); await session.waitForIdle(); };
    const has = (request, role, value) => request.some((message) => message.role === role && message.text === value);

    await t.test("A receipt returns before B; model continues or terminates", async () => {
      provider.setResponses([start(false), say("continued after receipt")]);
      await session.prompt("Start B, then continue");
      assert.equal(provider.state.callCount, 2);
      assert.equal(started.length, 1);
      assert.ok(has(calls[1], "toolResult", `Task accepted: ${started[0].jobId}`));
      assert.deepEqual(results(), []);
      assert.ok(session.isIdle);

      provider.setResponses([start(true), say("must not be consumed")]);
      await session.prompt("Start B and terminate the turn");
      assert.equal(provider.state.callCount, 3);
      assert.equal(provider.getPendingResponseCount(), 1);
      assert.equal(started.length, 2);
      const receipt = history.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "toolResult");
      assert.ok(receipt);
      assert.equal(receipt.message.isError, false);
      assert.equal(text(receipt.message), `Task accepted: ${started[1].jobId}`);
      assert.deepEqual(receipt.message.details, started[1]);
      assert.deepEqual(results(), []);
      assert.ok(session.isIdle);
    });

    const originFork = history.getLeafId();
    await t.test("User can prompt while B is pending; B progress stays out of the provider context", async () => {
      const job = started[1];
      progress(job, "B progress marker");
      await drain();
      assert.equal(provider.state.callCount, 3);
      assert.equal(entries("root-spike:progress").length, 1);
      assert.deepEqual(entries("root-spike:progress")[0].data, { ...job, text: "B progress marker" });
      assert.deepEqual(results(), []);

      provider.setResponses([say("user input accepted")]);
      await session.prompt("User input with B still pending");
      assert.equal(provider.state.callCount, 4);
      assert.ok(has(calls[3], "user", "User input with B still pending"));
      assert.ok(has(calls[3], "toolResult", `Task accepted: ${job.jobId}`));
      assert.ok(!JSON.stringify(calls[3]).includes("B progress marker"));
      assert.deepEqual(results(), []);
    });

    await t.test("B result rejects wrong handles and branches, then delivers exactly once on the origin", async () => {
      const job = started[1];
      const originTip = history.getLeafId();
      finish({ ...job, sessionId: "different-session" }, "wrong session");
      finish({ ...job, jobId: "unknown-job" }, "unknown job");
      await drain();
      assert.equal(provider.state.callCount, 4);
      assert.deepEqual(results(), []);

      assert.equal((await session.navigateTree(originFork)).cancelled, false);
      provider.setResponses([say("sibling response")]);
      await session.prompt("Sibling input sharing the same A receipt");
      const siblingTip = history.getLeafId();
      assert.ok(has(calls[4], "toolResult", `Task accepted: ${job.jobId}`));
      assert.ok(!history.getBranch().some((entry) => entry.id === originTip));
      assert.equal(provider.state.callCount, 5);
      finish(job, "original result marker");
      finish(job, "duplicate before delivery");
      await drain();
      assert.equal(history.getLeafId(), siblingTip);
      assert.equal(provider.state.callCount, 5);
      assert.deepEqual(results(), []);

      provider.setResponses([say("read B result")]);
      assert.equal((await session.navigateTree(originTip)).cancelled, false);
      await drain();
      assert.equal(provider.state.callCount, 6);
      assert.ok(has(calls[5], "user", "Task result: original result marker"));
      assert.ok(!has(calls[5], "user", "Sibling input sharing the same A receipt"));
      assert.equal(results().length, 1);
      assert.deepEqual(results()[0].details, job);
      assert.ok(history.getBranch().some((entry) => entry.id === results()[0].id));
      assert.ok(!history.getBranch(siblingTip).some((entry) => entry.id === results()[0].id));

      finish(job, "duplicate after delivery");
      await drain();
      assert.equal(provider.state.callCount, 6);
      assert.equal(results().length, 1);
    });

    await t.test("B result arriving during a user model call waits for Pi to settle", async () => {
      const requested = Promise.withResolvers();
      const release = Promise.withResolvers();
      provider.setResponses([async (context) => {
        requested.resolve();
        await release.promise;
        return say("finished user turn")(context);
      }, say("read the other B result")]);
      const run = session.prompt("Keep the model busy for this check");
      try {
        await Promise.race([requested.promise, run.then(() => assert.fail("Did not reach the provider"))]);
        finish(started[0], "result while busy");
        await setImmediate();
        assert.ok(session.isStreaming);
        assert.equal(provider.state.callCount, 7);
        assert.equal(results().length, 1);
      } finally {
        release.resolve();
        await run;
      }
      await drain();
      assert.equal(provider.state.callCount, 8);
      assert.ok(!has(calls[6], "user", "Task result: result while busy"));
      assert.ok(has(calls[7], "user", "Task result: result while busy"));
      assert.equal(results().length, 2);
      assert.deepEqual(extensionErrors, []);
    });
  } finally {
    cleanupSession?.();
    rmSync(scratch, { recursive: true, force: true });
  }
});
