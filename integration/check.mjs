import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const root = dirname(import.meta.dirname);
assert.ok(process.argv[2], "Pass the path to the installed Pi CLI");
const sdkDir = resolve(dirname(realpathSync(process.argv[2])), "../..");
const importFile = (path) => import(pathToFileURL(path).href);

test("Pi 1.7.0 foreground receipt, logical root delegation and branch-local final", { timeout: 15000 }, async () => {
  const scratch = mkdtempSync(join(import.meta.dirname, ".run-"));
  const allowB = Promise.withResolvers();
  const allowC = Promise.withResolvers();
  const cRequested = Promise.withResolvers();
  let session, pool, work, handle;
  try {
    process.env.PI_CODING_AGENT_PATH = sdkDir;
    process.env.PI_CODING_AGENT_DIR = scratch;
    process.env.TMPDIR = scratch;
    process.env.PI_OFFLINE = "1";
    process.env.JITI_FS_CACHE = "0";
    const require = createRequire(join(sdkDir, "package.json"));
    const ai = require.resolve.paths("@earendil-works/pi-ai")
      .map((path) => join(path, "@earendil-works/pi-ai"))
      .find((path) => existsSync(join(path, "package.json")));
    assert.ok(ai, "Pi's installed pi-ai dependency was not found");
    assert.equal(require(join(ai, "package.json")).version, "1.7.0");
    const { fauxProvider, fauxAssistantMessage, fauxToolCall } = await importFile(join(ai, "dist/providers/faux.js"));
    const { createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime,
      SessionManager, SettingsManager, VERSION } = await importFile(join(sdkDir, "dist/index.js"));
    const { createWorkerPool, messageText, piVersion } = await import("../worker-spike/src/worker.mjs");
    assert.equal(VERSION, "1.7.0");
    assert.equal(piVersion, VERSION);

    const foreground = fauxProvider({ provider: "integration-a" });
    const background = fauxProvider({ provider: "integration-bc" });
    const bus = createEventBus();
    const settings = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const runtime = await ModelRuntime.create({ authPath: join(scratch, "auth.json"), modelsPath: null, refreshOnCreate: false });
    runtime.registerNativeProvider(background.provider);
    const loader = new DefaultResourceLoader({
      cwd: scratch, agentDir: scratch, eventBus: bus, settingsManager: settings,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [join(root, "root-spike", "root-extension.ts")],
      extensionFactories: [(pi) => pi.registerProvider(foreground.provider)],
    });
    await loader.reload();
    assert.deepEqual(loader.getExtensions().errors, []);
    const history = SessionManager.inMemory(scratch);
    ({ session } = await createAgentSession({
      cwd: scratch, agentDir: scratch, resourceLoader: loader, settingsManager: settings,
      sessionManager: history, modelRuntime: runtime, model: foreground.getModel(), noTools: true,
    }));
    const extensionErrors = [];
    await session.bindExtensions({ onError: (error) => extensionErrors.push(error.event) });

    const task = "Submit a task that needs a child result";
    const cResult = "integration C result";
    const progressText = "B waiting for C";
    const hasText = (messages, role, text) => messages.some((message) =>
      message.role === role && messageText(message) === text);
    const custom = (type) => history.getBranch().filter((entry) => entry.customType === type);
    let returnedToA;
    foreground.setResponses([
      fauxAssistantMessage(fauxToolCall("spike_submit", { task, terminate: true })),
      fauxAssistantMessage("foreground remains available"),
      fauxAssistantMessage("sibling branch response"),
      ({ messages }) => { returnedToA = messages; return fauxAssistantMessage("A read B's result"); },
    ]);
    background.setResponses([
      async () => {
        await allowB.promise;
        return fauxAssistantMessage(fauxToolCall("delegate", { task: "Produce the child result" }));
      },
      async () => {
        cRequested.resolve();
        await allowC.promise;
        return fauxAssistantMessage(cResult);
      },
      ({ messages }) => {
        const inputs = messages.filter((message) => message.role === "user").map(messageText).map(JSON.parse);
        const rootTask = inputs.find(input => input.task === task && input.parentId === null);
        assert.ok(rootTask);
        const child = inputs.find(input => input.event === "completed" && input.parentId === rootTask.jobId);
        assert.equal(child?.result, cResult);
        return fauxAssistantMessage(`B consumed: ${child.result}`);
      },
    ]);

    pool = createWorkerPool({
      cwd: scratch, sessionDir: join(scratch, "workers"), agentDir: scratch, maxActive: 1,
      model: background.getModel(), modelRuntime: runtime,
      onProgress: ({ kind }) => {
        if (kind === "waiting_child") bus.emit("root-spike:progress-update", { ...handle, text: progressText });
      },
    });
    bus.on("root-spike:submit", ({ handle: receipt, task: submitted }) => {
      handle = receipt;
      work = (async () => {
        const { jobId } = pool.dispatch({ task: submitted });
        const final = await pool.done(jobId);
        bus.emit("root-spike:finished", { ...receipt, text: final.result });
        return final;
      })();
      void work.catch(() => {}); // Observed below after the A receipt.
    });

    await session.prompt(task);
    assert.ok(work, "A did not start a worker job");
    const receipt = history.buildSessionContext().messages.find((message) => message.role === "toolResult");
    assert.equal(receipt?.isError, false);
    assert.equal(messageText(receipt), `Task accepted: ${handle.jobId}`);
    assert.deepEqual(receipt.details, handle);
    assert.equal(foreground.state.callCount, 1);
    assert.equal(custom("root-spike:result").length, 0);
    console.log("Foreground receipt recorded before task completion. Foreground requests=1");

    allowB.resolve();
    await Promise.race([cRequested.promise, work.then(() => assert.fail("B completed without a C request"))]);
    assert.deepEqual(custom("root-spike:progress").map(({ data }) => data), [{ ...handle, text: progressText }]);
    assert.equal(custom("root-spike:result").length, 0);
    assert.equal(foreground.state.callCount, 1);
    console.log("The waiting_child progress entry preserved the foreground request count");

    const fork = history.getLeafId();
    await session.prompt("User input while task is pending");
    const origin = history.getLeafId();
    await session.navigateTree(fork);
    await session.prompt("Sibling input");
    const sibling = history.getLeafId();
    allowC.resolve();
    const final = await work;
    await setImmediate();
    await session.waitForIdle();
    assert.equal(final.children.length, 1);
    assert.equal(final.result, `B consumed: ${cResult}`);
    const events = pool.events;
    const seq = (kind, id) => events.find(event => event.kind === kind && event.job === id)?.seq;
    const tool = events.find(({ kind, job, event }) => kind === "sdk" && job === final.jobId &&
      event.type === "tool_execution_end" && event.toolName === "delegate");
    assert.equal(tool?.event.result.details.accepted, true);
    assert.equal(tool.event.result.terminate, true);
    const [first, reopened] = events.filter((event) => event.kind === "session_opened" && event.job === final.jobId);
    assert.equal(reopened?.resumed, true);
    assert.equal(reopened.sessionFile, first.sessionFile);
    assert.ok(reopened.restored.some((message) => message.role === "toolResult" && message.toolName === "delegate"));
    const deliveries = events.filter((event) => event.kind === "delivered");
    const parent = final.jobId, [child] = final.children;
    assert.deepEqual(deliveries.map(e => [e.job, e.parentId]), [[child, parent], [parent, null]]);
    const order = [tool.seq, seq("settled", parent), seq("session_disposed", parent), seq("released", parent),
      seq("started", child), seq("released", child), deliveries[0].seq, reopened.seq,
      seq("consuming_child_event", parent), deliveries[1].seq];
    assert.ok(order.every((value, index) => value > (order[index - 1] ?? 0)), "Unexpected worker lifecycle order");
    assert.equal(pool.activeCount, 0);
    assert.equal(pool.liveSessions, 0);
    assert.equal(background.state.callCount, 3);
    console.log("Root tool acknowledged → settled/disposed/released → child replied → root reopened and finished");

    bus.emit("root-spike:finished", { ...handle, text: "duplicate" });
    await setImmediate();
    assert.equal(history.getLeafId(), sibling);
    assert.equal(custom("root-spike:result").length, 0);
    assert.equal(foreground.state.callCount, 3);
    await session.navigateTree(origin);
    await setImmediate();
    await session.waitForIdle();
    bus.emit("root-spike:finished", { ...handle, text: "late duplicate" });
    await setImmediate();
    await session.waitForIdle();
    const content = `Task result: ${final.result}`;
    assert.deepEqual(custom("root-spike:result").map((entry) => [entry.details, entry.content]), [[handle, content]]);
    assert.equal(foreground.state.callCount, 4);
    assert.ok(hasText(returnedToA, "user", content));
    assert.ok(!hasText(returnedToA, "user", progressText));
    assert.deepEqual(extensionErrors, []);
    console.log("Origin received the pool final once. Foreground requests=4, tree requests=3");
  } finally {
    allowB.resolve();
    allowC.resolve();
    try {
      await work?.catch(() => {});
      await setImmediate();
      await session?.waitForIdle();
      await pool?.dispose();
    } finally {
      session?.dispose();
      rmSync(scratch, { recursive: true, force: true });
    }
  }
});
