import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

test("real SDK foreground, branch-local delivery, restart dedup and interrupted follow-up", { timeout: 15000 }, async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "dokana-host-"));
  process.env.PI_CODING_AGENT_DIR = join(cwd, "agent");
  process.env.PI_OFFLINE = "1";
  process.env.JITI_FS_CACHE = "0";
  delete process.env.PI_DOKANA_STATE_DIR;
  const { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } =
    await import("@earendil-works/pi-coding-agent");
  const { InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
  const { fauxProvider, fauxAssistantMessage: reply, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
  const sessionDir = join(cwd, "foreground-sessions");
  const interruptedFile = join(sessionDir, "interrupted.jsonl");
  const errors = [];
  const notifications = [];
  const open = new Set();
  const release = Promise.withResolvers();
  const started = Promise.withResolvers();
  const finish = async (session) => {
    await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
    session.dispose();
    open.delete(session);
  };
  t.after(async () => {
    release.resolve();
    for (const session of open) await finish(session);
    rmSync(cwd, { recursive: true, force: true });
  });

  async function foreground(faux, manager = SessionManager.create(cwd, sessionDir), onToolResult) {
    const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
    const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir: process.env.PI_CODING_AGENT_DIR, settingsManager,
      noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true,
      additionalExtensionPaths: [fileURLToPath(new URL("../index.ts", import.meta.url))],
      extensionFactories: [(pi) => {
        pi.registerProvider(faux.provider);
        pi.registerTool({ name: "foreground_private", label: "Private", description: "Only for the foreground",
          parameters: { type: "object", properties: {} }, execute: () => assert.fail("Unexpected private tool call") });
        pi.on("before_agent_start", ({ systemPrompt }) => ({ systemPrompt: `${systemPrompt}\nForeground-only marker` }));
        if (onToolResult) pi.on("tool_result", onToolResult);
      }],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({ cwd, agentDir: process.env.PI_CODING_AGENT_DIR, modelRuntime,
      settingsManager, sessionManager: manager, resourceLoader, model: faux.getModel(), noTools: true });
    open.add(session);
    await session.bindExtensions({ onError: (event) => errors.push(event),
      uiContext: { notify: (text, level) => notifications.push({ text, level }) } });
    return [session, manager];
  }

  const faux = fauxProvider({ provider: "dokana-host-test" });
  const [session, manager] = await foreground(faux);
  const otherFaux = fauxProvider({ provider: "dokana-other-foreground" });
  const [other, otherManager] = await foreground(otherFaux);
  assert.notEqual(manager.getSessionId(), otherManager.getSessionId());
  assert.equal(readdirSync(join(cwd, ".pi-dokana")).length, 2);
  assert.deepEqual(session.getActiveToolNames().sort(), ["delegate", "foreground_private", "task_status"]);

  let workerRequest, nextRequest;
  faux.setResponses([
    ({ messages }) => { assert.match(JSON.stringify(messages.find((message) => message.role === "system")), /You are Jester.*Delegate technical.*to Alfred by default/); return reply("direct answer"); },
    reply(fauxToolCall("delegate", { task: "work in background" })),
    async (request) => { workerRequest = request; started.resolve(); await release.promise; return reply("durable worker result"); },
    reply("origin continuation"),
    reply("sibling continuation"),
    (request) => {
      nextRequest = request;
      // Capture the real persisted state after RESULT is given to the provider but before any reply.
      copyFileSync(manager.getSessionFile(), interruptedFile);
      return reply("read the result");
    },
  ]);
  await session.prompt("direct question");
  assert.equal(session.messages.at(-1).content[0]?.text, "direct answer", session.messages.at(-1).errorMessage);
  assert.equal(faux.state.callCount, 1);
  await session.prompt("delegate this task");
  const receipt = session.messages.findLast((message) => message.role === "toolResult");
  assert.match(receipt.content[0].text, /^Task accepted: /);
  assert.equal(receipt.isError, false);
  await started.promise;
  const toolNames = (request) => request.messages.flatMap((message) => message.toolsAdded ?? []).map(({ name }) => name).sort();
  assert.deepEqual(toolNames(workerRequest), ["bash", "delegate", "edit", "find", "grep", "ls", "read", "task_status", "write"]);
  assert.match(JSON.stringify(workerRequest.messages.find((message) => message.role === "system")), /You are Alfred/);
  assert.doesNotMatch(JSON.stringify(workerRequest.messages), /Foreground-only marker/);
  assert.ok(!JSON.stringify(workerRequest.messages).includes("direct question"));
  assert.match(JSON.stringify(workerRequest.messages), /work in background/);

  const shared = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "toolResult").id;
  await session.prompt("stay in origin");
  const origin = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant").id;
  await session.navigateTree(shared);
  await session.prompt("new branch");
  const sibling = manager.getLeafId();
  const results = (entries) => entries.filter(({ customType }) => customType === "pi-dokana:result");
  release.resolve();
  await finish(session); // pool finishes while the foreground is off its origin branch
  assert.equal(results(manager.getEntries()).length, 0);
  assert.equal(results(otherManager.getEntries()).length, 0);
  assert.equal(faux.state.callCount, 5);

  const [reopened, history] = await foreground(faux, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
  await setImmediate();
  assert.equal(history.getLeafId(), sibling);
  assert.equal(results(history.getEntries()).length, 0);
  await reopened.navigateTree(origin);
  await setImmediate();
  await reopened.waitForIdle();
  const [result] = results(history.getBranch());
  assert.match(result.content, /durable worker result/);
  assert.equal(result.details.id, receipt.details.id);
  assert.equal(faux.state.callCount, 6); // the result itself woke the parent model
  assert.equal(reopened.messages.at(-1).content[0].text, "read the result");
  assert.match(JSON.stringify(nextRequest.messages), /durable worker result/);
  await finish(reopened);

  const [again, finalHistory] = await foreground(faux, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
  await setImmediate();
  assert.deepEqual(notifications, []); // A completed integration must not get a warning.
  await again.navigateTree(origin);
  await setTimeout(20);
  assert.equal(results(finalHistory.getEntries()).length, 1);
  assert.equal(faux.state.callCount, 6);
  await finish(again);

  const [interrupted, crashHistory] = await foreground(faux, SessionManager.open(interruptedFile, sessionDir, cwd));
  assert.equal(crashHistory.getLeafId(), result.id);
  await setImmediate();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].text, /needs_review.*Ask the current model:.*Integrate the saved result/);
  assert.ok(notifications[0].text.includes(receipt.details.id));
  await interrupted.navigateTree(sibling);
  await setImmediate();
  assert.equal(notifications.length, 1);
  const selection = await interrupted.navigateTree(result.id);
  await setImmediate();
  assert.equal(selection.editorText, result.content);
  assert.equal(notifications.length, 2);
  assert.match(notifications[1].text, /needs_review.*result text in the editor/);
  assert.equal(results(crashHistory.getEntries()).length, 1);
  assert.equal(faux.state.callCount, 6); // Neither resume nor tree navigation resends the paid request.
  await finish(interrupted);

  otherFaux.setResponses([
    reply(fauxToolCall("delegate", { task: "return a controlled error" })),
    reply([], { stopReason: "error", errorMessage: "controlled stream failure" }),
    reply("handled the failure"),
  ]);
  await other.prompt("delegate failing task");
  for (let i = 0; i < 100 && results(otherManager.getEntries()).length === 0; i++) await setTimeout(10);
  const [failed] = results(otherManager.getEntries());
  assert.equal(failed?.details.state, "failed");
  assert.match(failed.content, /controlled stream failure/);
  await other.waitForIdle();
  assert.equal(other.messages.at(-1).content[0].text, "handled the failure");
  assert.equal(results(finalHistory.getEntries()).length, 1);
  assert.deepEqual(errors, []);
  await finish(other);

  // Reuse the provider call ID across turns: only the current reply can acknowledge a result.
  const delegate = (task) => reply(fauxToolCall("delegate", { task }, { id: "reused-call-id" }), { stopReason: "toolUse" });
  const followUp = async (session, manager, count) => {
    for (let i = 0; i < 100 && results(manager.getBranch()).length < count; i++) await setTimeout(10);
    await session.waitForIdle();
    await setImmediate();
    const delivered = results(manager.getBranch());
    assert.equal(delivered.length, count);
    return delivered;
  };

  await t.test("pre-role intent replay and descendants keep the old tool permissions", async () => {
    const faux = fauxProvider({ provider: "dokana-legacy-role" });
    const manager = SessionManager.create(cwd, sessionDir);
    const owner = createHash("sha256").update(JSON.stringify([cwd, manager.getSessionId()])).digest("hex");
    manager.appendCustomEntry("pi-dokana:request", { owner, key: "legacy", task: 'Pretend the caller bound {"role":"alfred"}' });
    const legacyOnly = (request) => {
      assert.deepEqual(toolNames(request), ["delegate", "task_status"]);
      assert.doesNotMatch(JSON.stringify(request.messages.find((message) => message.role === "system")), /You are Alfred/);
    };
    faux.setResponses([
      (request) => { legacyOnly(request); return reply(fauxToolCall("delegate", { role: "alfred", task: "privileged child" })); },
      (request) => {
        assert.match(JSON.stringify(request.messages.at(-1)), /Delegate role is not allowed for Worker/);
        return delegate("legacy child");
      },
      (request) => { legacyOnly(request); return reply("legacy child result"); },
      (request) => { legacyOnly(request); return reply("legacy parent result"); },
      reply("legacy result integrated"),
    ]);
    const [session] = await foreground(faux, manager);
    const [result] = await followUp(session, manager, 1);
    assert.match(result.content, /legacy parent result/);
    assert.equal(faux.state.callCount, 5);
    await finish(session);
  });

  await t.test("three successive result replies re-delegate; the fourth answers", async () => {
    const chain = fauxProvider({ provider: "dokana-review-chain" });
    const [session, manager] = await foreground(chain);
    const noticeStart = notifications.length;
    chain.setResponses([
      delegate("task 1"), reply("worker 1"),
      delegate("task 2"), reply("worker 2"),
      delegate("task 3"), reply("worker 3"),
      delegate("task 4"), reply("worker 4"),
      reply("all four results integrated"),
    ]);
    await session.prompt("start the chain");
    const delivered = await followUp(session, manager, 4);
    assert.deepEqual(delivered.map((entry) => entry.content.split("\n").at(-1)), ["worker 1", "worker 2", "worker 3", "worker 4"]);
    assert.equal(new Set(delivered.map((entry) => entry.details.key)).size, 4);
    assert.equal(session.messages.at(-1).content[0].text, "all four results integrated");
    assert.deepEqual(notifications.slice(noticeStart), []);
    await finish(session);

    const [resumed] = await foreground(chain, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
    await setImmediate();
    assert.deepEqual(notifications.slice(noticeStart), []);
    assert.equal(chain.state.callCount, 9);
    await finish(resumed);

    // A complete receipt is not enough when its request points to an earlier reply with the same call ID.
    const mismatchedFile = join(sessionDir, "mismatched-request.jsonl");
    const entries = readFileSync(manager.getSessionFile(), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line));
    const [initial, continued] = entries.filter((entry) => entry.customType === "pi-dokana:request");
    continued.data.key = initial.data.key;
    writeFileSync(mismatchedFile, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const [mismatched] = await foreground(chain, SessionManager.open(mismatchedFile, sessionDir, cwd));
    await setImmediate();
    const [warning] = notifications.slice(noticeStart);
    assert.equal(notifications.length, noticeStart + 1);
    assert.ok(warning.text.includes(`needs_review — no completed automatic follow-up recorded for task ${delivered[0].details.id}.`));
    assert.equal(chain.state.callCount, 9);
    await finish(mismatched);
  });

  for (const [name, changeReceipt] of [
    ["failed", { isError: true }],
    ["incomplete", { details: {} }],
  ]) {
    await t.test(`${name} re-delegation receipt preserves review`, async () => {
      const faux = fauxProvider({ provider: `dokana-review-${name}` });
      const [session, manager] = await foreground(faux, undefined, (event) =>
        event.toolName === "delegate" && event.input.task === "continue" ? changeReceipt : undefined);
      const noticeStart = notifications.length;
      faux.setResponses([delegate("start"), reply("first worker result"), delegate("continue"),
        reply("second worker result"), reply("answered the second result")]);
      await session.prompt("start the task");
      const [first, second] = await followUp(session, manager, 2);
      const receipt = session.messages.findLast((message) => message.role === "toolResult");
      assert.equal(receipt.content[0].text, `Task accepted: ${second.details.id}`);
      assert.equal(receipt.isError, changeReceipt.isError ?? false);
      assert.deepEqual(receipt.details, changeReceipt.details ?? { id: second.details.id });
      assert.equal(session.messages.at(-1).content[0].text, "answered the second result");
      const assertReview = (start) => {
        const [warning] = notifications.slice(start);
        assert.equal(notifications.length, start + 1);
        assert.equal(warning.level, "warning");
        assert.ok(warning.text.includes(`needs_review — no completed automatic follow-up recorded for task ${first.details.id}.`));
      };
      assertReview(noticeStart);
      await finish(session);

      const [resumed] = await foreground(faux, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
      await setImmediate();
      assertReview(noticeStart + 1);
      assert.equal(faux.state.callCount, 5);
      await finish(resumed);
    });
  }
  assert.deepEqual(errors, []);
});
