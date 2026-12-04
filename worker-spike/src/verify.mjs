import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, realpath, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = dirname(import.meta.dirname);
const piCli = process.argv[2];
assert.ok(piCli || process.env.PI_CODING_AGENT_PATH, "Pass the path to the installed Pi CLI");
const sdkRoot = piCli ? resolve(dirname(await realpath(piCli)), "../..") : process.env.PI_CODING_AGENT_PATH;
process.env.PI_CODING_AGENT_PATH = sdkRoot;
const require = createRequire(join(resolve(sdkRoot), "package.json"));
const ai = require.resolve.paths("@earendil-works/pi-ai")
  .map((path) => join(path, "@earendil-works/pi-ai"))
  .find((path) => existsSync(join(path, "package.json")));
assert.ok(ai, "Pi's installed pi-ai dependency was not found");
const { createAssistantMessageEventStream } = await import(pathToFileURL(join(ai,
  "dist/utils/event-stream.js")).href);
const runRoot = await mkdtemp(join(root, ".verify-"));
process.env.PI_CODING_AGENT_DIR = runRoot;
process.env.TMPDIR = runRoot;
process.env.PI_OFFLINE = "1";
process.env.JITI_FS_CACHE = "0";
const evidence = { status: "running",
  model: "local controlled stream (no network)", probes: {} };
let releaseResponse;
const responseGate = new Promise((resolve) => { releaseResponse = resolve; });

function streamFactory(calls, handler) {
  return (model, context) => {
    const stream = createAssistantMessageEventStream();
    const snapshot = structuredClone(context.messages);
    calls.push(snapshot);
    void (async () => {
      const out = await handler(snapshot, calls.length - 1);
      if (out.wait) await out.wait;
      const content = out.toolCalls?.map((call) => ({ type: "toolCall", ...call })) ??
        [{ type: "text", text: out.text ?? "" }];
      const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
      const message = { role: "assistant", content, api: model.api, provider: model.provider,
        model: model.id, usage, stopReason: out.toolCalls?.length ? "toolUse" : "stop",
        timestamp: Date.now() };
      const partial = { ...message, content: [], stopReason: "pending" };
      stream.push({ type: "start", partial });
      content.forEach((part, contentIndex) => {
        partial.content.push(part);
        if (part.type === "text") {
          stream.push({ type: "text_start", contentIndex, partial: { ...partial } });
          stream.push({ type: "text_delta", contentIndex, delta: part.text, partial: { ...partial } });
          stream.push({ type: "text_end", contentIndex, content: part.text, partial: { ...partial } });
        } else {
          stream.push({ type: "toolcall_start", contentIndex, partial: { ...partial } });
          stream.push({ type: "toolcall_end", contentIndex, toolCall: part, partial: { ...partial } });
        }
      });
      stream.push({ type: "done", reason: message.stopReason, message });
      stream.end(message);
    })().catch((error) => {
      const failed = { role: "assistant", content: [], api: model.api, provider: model.provider,
        model: model.id, usage: {}, stopReason: "error", errorMessage: error.message,
        timestamp: Date.now() };
      stream.push({ type: "error", reason: "error", error: failed });
      stream.end(failed);
    });
    return stream;
  };
}
const jsonl = async (path) => (await readFile(path, "utf8")).trim().split("\n").map(JSON.parse);

try {
  const { createWorkerPool, messageText, openWorker, piVersion, runDelegation } = await import("./worker.mjs");
  evidence.piVersion = piVersion;
  assert.equal(piVersion, "1.7.0");

  // Custom-only is memory-only. A user message is on disk before the first assistant response.
  const firstCalls = [];
  const first = await openWorker({ cwd: runRoot, sessionDir: join(runRoot, "first-sessions"),
    agentDir: join(runRoot, "agent"),
    stream: streamFactory(firstCalls, () => ({ text: "first reply", wait: responseGate })) });
  const settledEvents = [];
  first.session.subscribe((e) => { if (e.type === "agent_settled") settledEvents.push(e); });
  await first.session.sendCustomMessage({ customType: "probe.first-write",
    content: "memory only", display: false }, { triggerTurn: false });
  assert.equal((await readdir(join(runRoot, "first-sessions"))).length, 0);
  const prompting = first.session.prompt("first user");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(first.session.sessionFile);
  const pendingFile = await jsonl(first.session.sessionFile);
  assert.ok(pendingFile.some((e) => e.type === "message" && e.message.role === "user"));
  assert.ok(!pendingFile.some((e) => e.type === "message" && e.message.role === "assistant"));
  releaseResponse();
  await prompting;
  assert.deepEqual(settledEvents, [{ type: "agent_settled", aborted: false }]);
  assert.ok(firstCalls[0].some((m) => m.role === "user" && messageText(m) === "memory only"));
  await first.session.sendCustomMessage({ customType: "probe.custom",
    content: "persisted custom", display: true }, { triggerTurn: false });
  first.session.dispose();
  assert.equal((await jsonl(first.session.sessionFile)).at(-1).customType, "probe.custom");
  const resumed = await openWorker({ cwd: runRoot, sessionDir: join(runRoot, "first-sessions"),
    agentDir: join(runRoot, "agent"), sessionFile: first.session.sessionFile,
    stream: streamFactory([], () => ({ text: "unused" })) });
  assert.ok(resumed.restored.some((m) => m.customType === "probe.custom"));
  resumed.session.dispose();
  evidence.probes.firstWriteAndEvents = { pass: true,
    rolesBeforeFirstResponse: pendingFile.filter((e) => e.type === "message").map((e) => e.message.role),
    settledEvents, customContextSentToModel: true, customEntryPersisted: true,
    exactOpenRestoredCustom: true };

  // One all-terminating tool stops without a second model request.
  const toolCalls = [], toolEvents = [], toolResults = [];
  const toolWorker = await openWorker({ cwd: runRoot, sessionDir: join(runRoot, "batch-sessions"),
    agentDir: join(runRoot, "agent"), stream: streamFactory(toolCalls, () => ({
      toolCalls: [{ id: "tool-stop", name: "delegate", arguments: { task: "stop after tool" } }],
    })), onEvent: (kind, event) => { if (kind === "delegate") return { accepted: true }; if (kind === "sdk") { toolEvents.push(event.type);
      if (event.type === "tool_execution_end") toolResults.push(event.result); } } });
  await toolWorker.session.prompt("batch stop", { expandPromptTemplates: false });
  assert.equal(toolCalls.length, 1);
  assert.ok(toolEvents.includes("tool_execution_start"));
  assert.ok(toolEvents.indexOf("agent_end") < toolEvents.indexOf("agent_settled"));
  assert.equal(toolResults[0]?.terminate, true);
  toolWorker.session.dispose();
  evidence.probes.toolBatchStop = { pass: true, modelCalls: toolCalls.length,
    order: toolEvents.filter((k) => ["agent_end", "agent_settled"].includes(k)), terminate: true };

  // A mixed batch must not stop: not every finalized result has terminate=true.
  const mixedCalls = [];
  let ordinaryRan = false;
  const mixed = await openWorker({ cwd: runRoot, sessionDir: join(runRoot, "mixed-sessions"),
    agentDir: join(runRoot, "agent"), stream: streamFactory(mixedCalls, (_m, index) =>
      index === 0 ? { toolCalls: [{ id: "mixed-delegate", name: "delegate",
        arguments: { task: "mixed" } }, { id: "ordinary", name: "ordinary_probe", arguments: {} }] } :
        { text: "continued after mixed batch" }), onEvent: () => ({ accepted: true }),
    toolNames: ["delegate", "ordinary_probe"], customTools: [{ name: "ordinary_probe",
      label: "probe", description: "probe", parameters: { type: "object", properties: {},
        additionalProperties: false }, execute: async () => { ordinaryRan = true;
        return { content: [{ type: "text", text: "ordinary" }] }; } }] });
  await mixed.session.prompt("mixed batch", { expandPromptTemplates: false });
  assert.equal(mixedCalls.length, 2);
  assert.equal(ordinaryRan, true);
  mixed.session.dispose();
  evidence.probes.mixedBatchNegative = { pass: true, modelCalls: mixedCalls.length, ordinaryRan };

  const calls = [];
  const options = { cwd: runRoot, sessionDir: join(runRoot, "main-sessions"), agentDir: join(runRoot, "agent"), maxActive: 1 };
  const pool = createWorkerPool({ ...options, stream: streamFactory(calls, (messages, index) => {
    const [input, ...children] = messages.filter(m => m.role === "user").map(m => JSON.parse(messageText(m)));
    const n = Number(input.task);
    const delegate = task => ({ toolCalls: [{ id: `delegate-${index}`, name: "delegate", arguments: { task } }] });
    if (n > 0 && !children.length) return delegate(String(n - 1));
    if (n === 2 && children.length === 1) return delegate("extra");
    return { text: children.length ? `${n}(${children.map(x => x.result).join(",")})` : input.task };
  }) });
  const { jobId } = pool.dispatch({ task: "4" });
  for (const spec of [{ task: "forge", parentId: jobId }, { jobId, result: "skip" }, jobId]) {
    assert.throws(() => pool.dispatch(spec), /only task/);
  }
  const final = await pool.done(jobId);
  await pool.dispose();
  assert.equal(final.result, "4(3(2(1(0),extra)))");
  assert.equal(pool.liveSessions, 0);
  assert.equal(pool.activeCount, 0);
  const events = pool.events;
  const of = kind => events.filter(e => e.kind === kind);
  assert.equal(calls.length, 11);
  assert.equal(of("created").length, 6);
  let cursor = 0;
  assert.equal(of("started").length, calls.length);
  for (const opened of of("session_opened")) assert.deepEqual(opened.tools, ["delegate"]);
  for (const start of of("started")) {
    assert.ok(start.seq > cursor);
    const slice = events.slice(start.seq);
    for (const check of [e => e.kind === "sdk" && e.event.type === "agent_settled", e => e.kind === "settled",
      e => e.kind === "session_disposed", e => e.kind === "released"]) {
      cursor = slice.find(e => e.seq > cursor && e.job === start.job && check(e)).seq;
    }
  }
  const deliveries = of("delivered");
  assert.equal(deliveries.length, 6);
  assert.equal(new Set(deliveries.map(e => e.job)).size, 6);
  for (const { job, parentId } of of("created")) {
    const delivered = deliveries.find(e => e.job === job);
    assert.equal(delivered.parentId, parentId);
    if (parentId === null) { assert.equal(job, jobId); continue; }
    const wait = of("waiting_child").find(e => e.job === parentId && e.childId === job);
    const start = of("started").find(e => e.job === job);
    const consumed = of("consuming_child_event").find(e => e.childId === job && e.job === parentId);
    assert.ok(wait.seq < start.seq && start.seq < delivered.seq && delivered.seq < consumed.seq);
    const parent = pool.getJob(parentId);
    const opened = of("session_opened").findLast(e => e.job === parentId && e.seq < consumed.seq);
    assert.equal(opened.resumed, true);
    assert.equal(opened.sessionFile, parent.sessionFile);
    assert.ok(opened.restored.some(m => m.customType === "worker.task"));
    assert.ok(opened.restored.some(m => m.role === "assistant" && m.content.some(p => p.type === "toolCall")));
    assert.ok(opened.restored.some(m => m.role === "toolResult" && m.details?.jobId === job));
    const disk = await jsonl(parent.sessionFile);
    assert.ok(disk.some(e => e.customType === "worker.event" && e.details.jobId === job && e.details.parentId === parentId));
    await assert.rejects(pool.done(job), /Unknown root/);
  }
  evidence.probes.tree = { final: final.result, modelCalls: calls.length,
    deliveries: deliveries.map(({ job, parentId }) => [job, parentId]),
    slices: of("started").map(({ job, resumed }) => ({ job, resumed })), liveSessions: pool.liveSessions };
  const direct = await runDelegation({ ...options, task: "direct", stream: streamFactory([], () => ({ text: "direct final" })) });
  assert.deepEqual(direct.job.children, []);
  assert.equal(direct.final.result, "direct final");
  const forged = await runDelegation({ ...options, task: "check routing", stream: streamFactory([], (messages, i) => {
    if (i === 0) return { toolCalls: [{ id: "child", name: "delegate", arguments: { task: "child" } }] };
    if (i === 1) return { toolCalls: [{ id: "forge", name: "delegate", arguments: { task: "skip a level", parentId: "job-1" } }] };
    if (i === 2) assert.equal(messages.at(-1).isError, true);
    return { text: "finished" };
  }) });
  assert.equal(forged.events.filter(e => e.kind === "created").length, 2);
  evidence.probes.routingNegatives = { externalParentRejected: true, forgedResultRejected: true,
    childHandleCannotResolveFinal: true, modelCannotOverrideParent: true };
  evidence.status = "passed";
} catch (error) {
  evidence.status = "failed";
  evidence.failure = String(error.stack ?? error);
} finally {
  if (process.env.KEEP_SPIKE_TMP !== "1") await rm(runRoot, { recursive: true, force: true });
  else console.log(`Kept temporary run: worker-spike/${basename(runRoot)}`);
  console.log(JSON.stringify(evidence, null, 2));
  if (evidence.status !== "passed") process.exitCode = 1;
}
