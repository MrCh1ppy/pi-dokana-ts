import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { alfred, jester, parseDelegation } from "./roles.mjs";

test("neither Jester nor Alfred can use the delegation policy", () => {
  for (const caller of [jester, alfred]) {
    assert.deepEqual(caller.allowlist, []);
    for (const role of [undefined, null, "alfred", "jester", "Worker", "other"]) {
      assert.throws(() => parseDelegation(caller, { task: "must not run", role }),
        new RegExp(`Delegate role is not allowed for ${caller.display}`));
    }
  }
});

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

  async function foreground(faux, manager = SessionManager.create(cwd, sessionDir)) {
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
      }],
    });
    await resourceLoader.reload();
    assert.deepEqual(resourceLoader.getExtensions().errors, []);
    const { session } = await createAgentSession({ cwd, agentDir: process.env.PI_CODING_AGENT_DIR, modelRuntime,
      settingsManager, sessionManager: manager, resourceLoader, model: faux.getModel() });
    open.add(session);
    await session.bindExtensions({ onError: (event) => errors.push(event),
      uiContext: { notify: (text, level) => notifications.push({ text, level }) } });
    return [session, manager];
  }

  async function submit(session, task) {
    const from = notifications.length;
    await session.prompt(`/alfred ${task}`);
    const [notice] = notifications.splice(from);
    assert.equal(notice.level, "info");
    return /^Task accepted: (.+)$/.exec(notice.text)[1];
  }
  const requests = (entries) => entries.filter(({ customType }) => customType === "pi-dokana:request");
  const results = (entries) => entries.filter(({ customType }) => customType === "pi-dokana:result");
  const toolNames = (request) => request.messages.flatMap((message) => message.toolsAdded ?? []).map(({ name }) => name).sort();

  const faux = fauxProvider({ provider: "dokana-host-test" });
  const [session, manager] = await foreground(faux);
  const otherFaux = fauxProvider({ provider: "dokana-other-foreground" });
  const [other, otherManager] = await foreground(otherFaux);
  assert.notEqual(manager.getSessionId(), otherManager.getSessionId());
  assert.equal(readdirSync(join(cwd, ".pi-dokana")).length, 2);
  assert.deepEqual(session.getActiveToolNames(), []);

  let workerRequest, nextRequest;
  faux.setResponses([
    (request) => {
      assert.deepEqual(toolNames(request), []);
      assert.match(JSON.stringify(request.messages.find((message) => message.role === "system")), /You are Jester.*You have no tools/);
      return reply("direct answer");
    },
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
  await session.prompt("direct question; please delegate this to Alfred");
  assert.equal(session.messages.at(-1).content[0]?.text, "direct answer", session.messages.at(-1).errorMessage);
  assert.equal(faux.state.callCount, 1);
  assert.deepEqual(requests(manager.getEntries()), []);
  await session.prompt("/alfred   ");
  assert.deepEqual(notifications.pop(), { text: "pi-dokana: Usage: /alfred <task>", level: "error" });
  assert.deepEqual(requests(manager.getEntries()), []);
  assert.equal(faux.state.callCount, 1);
  const shared = manager.getLeafId();
  const runId = await submit(session, "  work in background  ");
  const [intent] = requests(manager.getEntries());
  assert.match(intent.data.key, /^alfred:/);
  assert.equal(intent.data.task, "work in background");
  assert.equal(intent.data.role, "alfred");
  await started.promise;
  assert.deepEqual(toolNames(workerRequest), ["bash", "edit", "find", "grep", "ls", "read", "task_status", "write"]);
  assert.match(JSON.stringify(workerRequest.messages.find((message) => message.role === "system")), /You are Alfred/);
  assert.doesNotMatch(JSON.stringify(workerRequest.messages), /Foreground-only marker/);
  assert.ok(!JSON.stringify(workerRequest.messages).includes("direct question"));
  assert.match(JSON.stringify(workerRequest.messages), /work in background/);

  await session.prompt("stay in origin");
  const origin = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant").id;
  await session.navigateTree(shared);
  await session.prompt("new branch");
  const sibling = manager.getLeafId();
  release.resolve();
  await finish(session); // pool finishes while the foreground is off its origin branch
  assert.equal(results(manager.getEntries()).length, 0);
  assert.equal(results(otherManager.getEntries()).length, 0);
  assert.equal(faux.state.callCount, 4);

  const [reopened, history] = await foreground(faux, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
  await setImmediate();
  assert.equal(history.getLeafId(), sibling);
  assert.equal(results(history.getEntries()).length, 0);
  await reopened.navigateTree(origin);
  await setImmediate();
  await reopened.waitForIdle();
  const [result] = results(history.getBranch());
  assert.match(result.content, /durable worker result/);
  assert.equal(result.details.id, runId);
  assert.equal(result.details.key, intent.data.key);
  assert.equal(faux.state.callCount, 5); // the result itself woke the parent model
  assert.equal(reopened.messages.at(-1).content[0].text, "read the result");
  assert.match(JSON.stringify(nextRequest.messages), /durable worker result/);
  assert.deepEqual(toolNames(nextRequest), []);
  await finish(reopened);

  const [again, finalHistory] = await foreground(faux, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
  await setImmediate();
  assert.deepEqual(notifications, []); // A completed integration must not get a warning.
  await again.navigateTree(origin);
  await setTimeout(20);
  assert.equal(results(finalHistory.getEntries()).length, 1);
  assert.equal(faux.state.callCount, 5);
  await finish(again);

  const [interrupted, crashHistory] = await foreground(faux, SessionManager.open(interruptedFile, sessionDir, cwd));
  assert.equal(crashHistory.getLeafId(), result.id);
  await setImmediate();
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].level, "warning");
  assert.match(notifications[0].text, /needs_review.*Ask the current model:.*Integrate the saved result/);
  assert.ok(notifications[0].text.includes(runId));
  await interrupted.navigateTree(sibling);
  await setImmediate();
  assert.equal(notifications.length, 1);
  const selection = await interrupted.navigateTree(result.id);
  await setImmediate();
  assert.equal(selection.editorText, result.content);
  assert.equal(notifications.length, 2);
  assert.match(notifications[1].text, /needs_review.*result text in the editor/);
  assert.equal(results(crashHistory.getEntries()).length, 1);
  assert.equal(faux.state.callCount, 5); // Neither resume nor tree navigation resends the paid request.
  await finish(interrupted);

  otherFaux.setResponses([
    reply([], { stopReason: "error", errorMessage: "controlled stream failure" }),
    reply("handled the failure"),
  ]);
  const failedId = await submit(other, "return a controlled error");
  // A slash command also works before the first foreground turn; its intent is already on disk.
  const savedIntent = requests(SessionManager.open(otherManager.getSessionFile(), sessionDir, cwd).getEntries());
  assert.equal(savedIntent.length, 1);
  assert.equal(savedIntent[0].data.task, "return a controlled error");
  for (let i = 0; i < 100 && results(otherManager.getEntries()).length === 0; i++) await setTimeout(10);
  const [failed] = results(otherManager.getEntries());
  assert.equal(failed?.details.state, "failed");
  assert.equal(failed.details.id, failedId);
  assert.match(failed.content, /controlled stream failure/);
  await other.waitForIdle();
  assert.equal(other.messages.at(-1).content[0].text, "handled the failure");
  assert.equal(results(finalHistory.getEntries()).length, 1);
  assert.deepEqual(errors, []);
  await finish(other);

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

  await t.test("durable command intent replays if interrupted before pool submission", async () => {
    const faux = fauxProvider({ provider: "dokana-replay-command" });
    const manager = SessionManager.create(cwd, sessionDir);
    const owner = createHash("sha256").update(JSON.stringify([cwd, manager.getSessionId()])).digest("hex");
    const { key, task, role } = savedIntent[0].data;
    manager.appendCustomEntry("pi-dokana:request", { owner, key, task, role });
    manager.appendMessage({ role: "user", content: [{ type: "text", text: `/alfred ${task}` }], timestamp: Date.now() });
    faux.setResponses([
      (request) => { assert.match(JSON.stringify(request.messages), /You are Alfred/); return reply("recovered worker intent"); },
      reply("recovered result integrated"),
    ]);
    const [session, history] = await foreground(faux, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
    const [result] = await followUp(session, history, 1);
    assert.match(result.content, /recovered worker intent/);
    assert.equal(result.details.key, key);
    assert.equal(faux.state.callCount, 2);
    await finish(session);
  });

  for (const variant of ["valid", "failed", "incomplete", "mismatched"]) {
    await t.test(`historical ${variant} re-delegation receipt on resume`, async () => {
      const faux = fauxProvider({ provider: `dokana-review-${variant}` });
      const manager = SessionManager.create(cwd, sessionDir);
      const owner = createHash("sha256").update(JSON.stringify([cwd, manager.getSessionId()])).digest("hex");
      const first = manager.appendMessage(delegate("start"));
      const firstKey = `${first}:reused-call-id`;
      manager.appendCustomMessageEntry("pi-dokana:result", "first worker result", true, { owner, id: "first", key: firstKey });
      const second = manager.appendMessage(delegate("continue"));
      const key = variant === "mismatched" ? firstKey : `${second}:reused-call-id`;
      manager.appendCustomEntry("pi-dokana:request", { owner, key, task: "continue", role: "alfred" });
      manager.appendMessage({ role: "toolResult", toolCallId: "reused-call-id", toolName: "delegate",
        content: [{ type: "text", text: "Task accepted: second" }], details: variant === "incomplete" ? {} : { id: "second" },
        isError: variant === "failed", timestamp: Date.now() });
      manager.appendCustomMessageEntry("pi-dokana:result", "second worker result", true, { owner, id: "second", key });
      manager.appendMessage(reply("answered the second result"));
      const noticeStart = notifications.length;
      const [resumed] = await foreground(faux, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
      await setImmediate();
      const notices = notifications.slice(noticeStart);
      assert.equal(notices.length, variant === "valid" ? 0 : 1);
      if (notices.length) assert.match(notices[0].text, /needs_review — no completed automatic follow-up recorded for task first\./);
      assert.equal(faux.state.callCount, 0);
      await finish(resumed);
    });
  }
  assert.deepEqual(errors, []);
});
