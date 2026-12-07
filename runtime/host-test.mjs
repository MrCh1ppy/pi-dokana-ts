import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate, setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { Journal } from "../worker-spike/src/journal.mjs";
import { alfred, jester, parseDelegation, workerPolicy } from "./roles.mjs";

test("exact role tool and delegation matrix, including closed deep-worker and legacy", () => {
  const read = ["read", "grep", "find", "ls"];
  const coding = [...read, "bash", "edit", "write"];
  const matrix = [
    [jester, ["delegate"], ["alfred"]],
    [alfred, [...coding, "delegate"], ["explorer", "oracle", "low-worker", "medium-worker", "frontend-worker"]],
    [workerPolicy("oracle"), read, []],
    [workerPolicy("explorer"), [...read, "bash"], []],
    ...["low-worker", "medium-worker", "frontend-worker", "deep-worker"].map((role) => [workerPolicy(role), coding, []]),
    [workerPolicy(null), ["delegate"], []],
  ];
  const targets = [...matrix.map(([policy]) => policy.id), "unknown", "constructor", "__proto__", ["alfred"], 42];
  for (const [policy, tools, allowedTargets] of matrix) {
    assert.deepEqual([...policy.tools].sort(), [...tools, "task_status"].sort(), policy.display);
    assert.deepEqual(policy.allowedTargets, allowedTargets);
    for (const role of targets) {
      const assign = () => parseDelegation(policy, { task: "  work  ", title: " Work ", role });
      if (allowedTargets.includes(role)) assert.deepEqual(assign(), { task: "work", title: "Work", role });
      else assert.throws(assign, new RegExp(`Delegate role is not allowed for ${policy.display}`));
    }
    const implicit = () => parseDelegation(policy, { task: "  work  ", title: " Work " });
    if (policy === jester || policy.id === null) {
      assert.deepEqual(implicit(), { task: "work", title: "Work", role: policy === jester ? "alfred" : null });
    } else assert.throws(implicit, /explicit role|role is not allowed/);
  }
  for (const role of ["jester", "constructor", "__proto__", ["oracle"]]) {
    assert.throws(() => workerPolicy(role), /Unsupported worker role/);
  }
  assert.throws(() => parseDelegation(alfred, { task: " ", title: "Work", role: "oracle" }), /non-empty task/);
  assert.throws(() => parseDelegation(alfred, { task: "work", title: "Work", role: "oracle", caller: "jester" }), /Invalid delegate input/);
  for (const fields of [{}, { title: null }, { title: "" }, { title: " \t " }, { title: "x".repeat(61) }]) {
    assert.throws(() => parseDelegation(jester, { task: "work", ...fields }), /requires a title/);
  }
  const maxTitle = "x".repeat(60);
  assert.equal(parseDelegation(jester, { task: "work", title: ` ${maxTitle} ` }).title, maxTitle);
  const maxEmojiTitle = "😀".repeat(30); // 60 UTF-16 code units.
  assert.equal(parseDelegation(jester, { task: "work", title: ` ${maxEmojiTitle} ` }).title, maxEmojiTitle);
  assert.throws(() => parseDelegation(jester, { task: "work", title: "😀".repeat(31) }), /requires a title/);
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

  const jesterTools = ["delegate", "task_status"];
  const requests = (entries) => entries.filter(({ customType }) => customType === "pi-dokana:request");
  const results = (entries) => entries.filter(({ customType }) => customType === "pi-dokana:result");
  const toolNames = (request) => request.messages.flatMap((message) => message.toolsAdded ?? []).map(({ name }) => name).sort();
  const toolResults = (session) => session.messages.filter(({ role }) => role === "toolResult");
  const statusCalls = (...inputs) => reply(inputs.map((input) => fauxToolCall("task_status", input)));
  const delegate = (task) => reply(fauxToolCall("delegate", { task, title: task }, { id: "reused-call-id" }), { stopReason: "toolUse" });
  function receiptId(session) {
    const receipt = toolResults(session).at(-1);
    assert.equal(receipt.toolName, "delegate");
    assert.equal(receipt.isError, false, receipt.content[0].text);
    assert.ok(receipt.details.id);
    assert.equal(receipt.content[0].text, `Task accepted: ${receipt.details.id}`);
    return receipt.details.id;
  }

  const faux = fauxProvider({ provider: "dokana-host-test" });
  const [session, manager] = await foreground(faux);
  const otherFaux = fauxProvider({ provider: "dokana-other-foreground" });
  const [other, otherManager] = await foreground(otherFaux);
  assert.notEqual(manager.getSessionId(), otherManager.getSessionId());
  assert.equal(readdirSync(join(cwd, ".pi-dokana")).length, 2);
  assert.deepEqual(session.getActiveToolNames(), jesterTools);
  session.setActiveToolsByName([...jesterTools, "read", "bash"]); // The turn must reapply Jester's loadout.

  let workerRequest, nextRequest, taskId;
  faux.setResponses([
    (request) => {
      assert.deepEqual(toolNames(request), jesterTools);
      assert.match(JSON.stringify(request.messages.find((message) => message.role === "system")), /You are Jester.*Use delegate to assign engineering work to Alfred/);
      return reply([
        fauxToolCall("read", { path: "package.json" }),
        fauxToolCall("bash", { command: "printf 'must not run'" }),
        fauxToolCall("delegate", { task: "must not run", title: "Denied", role: "jester" }),
      ]);
    },
    reply("direct answer"),
    delegate("  work in background  "),
    async (request) => { workerRequest = request; started.resolve(); await release.promise; return reply("durable worker result"); },
    statusCalls({}),
    reply("origin continuation"),
    () => statusCalls({}, { taskId, tree: true }, { runId, tree: true }),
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
  const denied = toolResults(session);
  assert.deepEqual(denied.map(({ toolName }) => toolName).sort(), ["bash", "delegate", "read"]);
  for (const result of denied) {
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, result.toolName === "delegate" ? /Delegate role is not allowed for Jester/ : /not found|unknown tool/i);
  }
  assert.equal(faux.state.callCount, 2);
  assert.deepEqual(requests(manager.getEntries()), []);
  await session.prompt("Please delegate this background task to Alfred");
  const runId = receiptId(session);
  const [intent] = requests(manager.getEntries());
  assert.equal(intent.data.key, `${intent.parentId}:reused-call-id`);
  assert.equal(intent.data.task, "work in background");
  assert.equal(intent.data.title, "work in background");
  assert.equal(intent.data.role, "alfred");
  await started.promise;
  assert.equal(results(manager.getEntries()).length, 0);
  assert.deepEqual(toolNames(workerRequest), ["bash", "delegate", "edit", "find", "grep", "ls", "read", "task_status", "write"]);
  assert.match(JSON.stringify(workerRequest.messages.find((message) => message.role === "system")), /You are Alfred/);
  assert.doesNotMatch(JSON.stringify(workerRequest.messages), /Foreground-only marker/);
  assert.ok(!JSON.stringify(workerRequest.messages).includes("direct question"));
  assert.match(JSON.stringify(workerRequest.messages), /work in background/);

  await session.prompt("stay in origin");
  const rows = JSON.parse(toolResults(session).at(-1).content[0].text);
  assert.deepEqual(rows.map(({ runId, status, role }) => [runId, status, role]), [[runId, "running", "alfred"]]);
  assert.equal(rows[0].title, "work in background");
  taskId = rows[0].taskId;
  const origin = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant").id;
  assert.ok(manager.getEntries().some((entry) => entry.customType === "pi-dokana:anchor" && entry.data.anchor === origin));
  // Simulate a historical branch with coding tools enabled, sharing the original request receipt.
  const sharedReceipt = manager.getBranch().findLast(({ message }) => message?.role === "toolResult" && message.toolName === "delegate");
  manager.branch(sharedReceipt.id);
  const oldLoadout = manager.appendMessage({ role: "system", content: "Old tool loadout", timestamp: Date.now(),
    toolsAdded: session.getAllTools().filter(({ name }) => ["read", "bash"].includes(name)) });
  manager.branch(origin);
  await session.navigateTree(oldLoadout);
  assert.deepEqual(session.getActiveToolNames(), jesterTools);
  assert.ok(manager.getBranch().includes(intent));
  assert.ok(manager.getBranch().includes(sharedReceipt));
  assert.ok(!manager.getBranch().some(({ id }) => id === origin));
  await session.prompt("new branch");
  const [list, filtered, unauthorized] = toolResults(session).slice(-3);
  for (const result of [list, filtered]) {
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), []);
  }
  assert.equal(unauthorized.isError, true);
  assert.match(unauthorized.content[0].text, /Unknown or unauthorized runId/);
  const sibling = manager.getLeafId();
  release.resolve();
  await finish(session); // pool finishes while the foreground is off its origin branch
  assert.equal(results(manager.getEntries()).length, 0);
  assert.equal(results(otherManager.getEntries()).length, 0);
  assert.equal(faux.state.callCount, 8);

  const [reopened, history] = await foreground(faux, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
  await setImmediate();
  assert.equal(history.getLeafId(), sibling);
  assert.deepEqual(reopened.getActiveToolNames(), jesterTools);
  assert.equal(results(history.getEntries()).length, 0);
  await reopened.navigateTree(origin);
  await setImmediate();
  await reopened.waitForIdle();
  const [result] = results(history.getBranch());
  assert.match(result.content, /durable worker result/);
  assert.equal(result.details.id, runId);
  assert.equal(result.details.key, intent.data.key);
  assert.equal(faux.state.callCount, 9); // the result itself woke the parent model
  assert.equal(reopened.messages.at(-1).content[0].text, "read the result");
  assert.match(JSON.stringify(nextRequest.messages), /durable worker result/);
  assert.deepEqual(toolNames(nextRequest), jesterTools);
  await finish(reopened);

  const [again, finalHistory] = await foreground(faux, SessionManager.open(manager.getSessionFile(), sessionDir, cwd));
  await setImmediate();
  assert.deepEqual(notifications, []); // A completed integration must not get a warning.
  await again.navigateTree(origin);
  await setTimeout(20);
  assert.equal(results(finalHistory.getEntries()).length, 1);
  assert.equal(faux.state.callCount, 9);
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
  assert.equal(faux.state.callCount, 9); // Neither resume nor tree navigation resends the paid request.
  await finish(interrupted);

  otherFaux.setResponses([
    delegate("return a controlled error"),
    reply([], { stopReason: "error", errorMessage: "controlled stream failure" }),
    reply("handled the failure"),
  ]);
  await other.prompt("Delegate a failing task");
  const failedId = receiptId(other);
  // Delegation on the first foreground turn persists the request on disk.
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
      (request) => { legacyOnly(request); return reply(fauxToolCall("delegate", { role: "alfred", task: "privileged child", title: "Denied" })); },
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

  for (const title of [undefined, "Replay title"]) await t.test(`durable delegate intent replays before pool submission (${title ?? "historical"})`, async () => {
    const faux = fauxProvider({ provider: "dokana-replay-delegate" });
    const manager = SessionManager.create(cwd, sessionDir);
    const owner = createHash("sha256").update(JSON.stringify([cwd, manager.getSessionId()])).digest("hex");
    const task = "finish the interrupted task";
    manager.appendMessage({ role: "user", content: [{ type: "text", text: "Delegate the task" }], timestamp: Date.now() });
    const call = manager.appendMessage(reply(fauxToolCall("delegate", { task, title }, { id: "reused-call-id" }), { stopReason: "toolUse" }));
    const key = `${call}:reused-call-id`;
    manager.appendCustomEntry("pi-dokana:request", { owner, key, task, ...(title === undefined ? {} : { title }), role: "alfred" });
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
    const journal = new Journal(join(cwd, ".pi-dokana", owner, "journal.sqlite"));
    try { assert.equal(journal.get(result.details.id).title, title ?? null); }
    finally { journal.close(); }
  });

  await t.test("a registered specialist is not a valid foreground replay target", async () => {
    const { createHost } = await import("./host.mjs");
    for (const role of ["oracle", "deep-worker"]) {
      const manager = SessionManager.create(cwd, sessionDir);
      const owner = createHash("sha256").update(JSON.stringify([cwd, manager.getSessionId()])).digest("hex");
      manager.appendCustomEntry("pi-dokana:request", { owner, key: "invalid-target", task: "must not run", role });
      await assert.rejects(createHost({}).open({ cwd, sessionManager: manager }), /Delegate role is not allowed for Jester/);
    }
  });

  await t.test("result integration can delegate again with a reused provider call ID", async () => {
    const faux = fauxProvider({ provider: "dokana-reused-call" });
    const [session, manager] = await foreground(faux);
    const noticeStart = notifications.length;
    faux.setResponses([delegate("first"), reply("first result"), delegate("second"), reply("second result"), reply("integrated both results")]);
    await session.prompt("Delegate the first task");
    const delivered = await followUp(session, manager, 2);
    assert.equal(new Set(delivered.map(({ details }) => details.key)).size, 2);
    assert.deepEqual(delivered.map(({ content }) => content.split("\n").at(-1)), ["first result", "second result"]);
    assert.equal(session.messages.at(-1).content[0].text, "integrated both results");
    assert.deepEqual(notifications.slice(noticeStart), []);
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
