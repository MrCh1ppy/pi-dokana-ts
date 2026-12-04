import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

assert.ok(process.argv[2], 'Usage: node runtime/task-status-cli-test.mjs "$(command -v pi)"');
const pi = resolve(process.argv[2]);
const scratch = mkdtempSync(join(tmpdir(), "dokana-status-cli-"));
const cwd = join(scratch, "foreground");
const agentDir = join(cwd, "agent");
const stateDir = join(cwd, "state");
const provider = "kimi-coding", model = "k3-256k";
const serverErrors = [];
const dStarted = Promise.withResolvers();
const releaseD = Promise.withResolvers();
let siblingId, rootId, callSequence = 0, dReleased = false;
const call = (name, args) => ({ tool_calls: [{ index: 0, id: `status-call-${++callSequence}`, type: "function",
  function: { name, arguments: JSON.stringify(args) } }] });
const textOf = (message) => typeof message?.content === "string" ? message.content :
  (message?.content ?? []).map((part) => part.text ?? "").join("");
const jsonUserMessages = (messages) => messages.filter((m) => m.role === "user").map((m) => {
  try { return JSON.parse(textOf(m)); } catch { return undefined; }
}).filter(Boolean);

async function responseFor(request) {
  assert.equal(request.model, model);
  const messages = request.messages;
  const lastUser = messages.findLast((m) => m.role === "user");
  const prompt = textOf(lastUser);
  const toolResults = messages.filter((m) => m.role === "tool");
  const statusResults = toolResults.filter((m) => m.name === "task_status" ||
    messages.some((a) => a.role === "assistant" && a.tool_calls?.some((c) => c.id === m.tool_call_id && c.function.name === "task_status")));

  if (prompt === "submit sibling") return call("delegate", { task: "S" });
  if (prompt === "submit chain") {
    const results = messages.slice(messages.lastIndexOf(lastUser)).filter((m) => m.role === "tool");
    if (!results.length) return call("delegate", { role: "not-a-role", task: "must not run" });
    assert.match(textOf(results[0]), /Delegate role is not allowed for Jester/);
    if (results.length === 1) return call("delegate", { role: "jester", task: "must not run" });
    assert.match(textOf(results[1]), /Delegate role is not allowed for Jester/);
    if (results.length === 2) return call("delegate", { callerRole: "alfred", task: "must not run" });
    assert.match(textOf(results[2]), /Invalid delegate input|callerRole: unknown field/i);
    return call("delegate", { task: "A" });
  }
  if (prompt === "query waiting status" || prompt === "query final status") {
    const promptIndex = messages.lastIndexOf(lastUser);
    const currentQueryHasResult = messages.slice(promptIndex).some((m) => m.role === "tool" &&
      messages.slice(promptIndex).some((a) => a.role === "assistant" && a.tool_calls?.some((c) =>
        c.id === m.tool_call_id && c.function.name === "task_status")));
    if (!currentQueryHasResult) return call("task_status", { runId: rootId, tree: true });
    return { content: "status query completed" };
  }
  if (prompt.startsWith("Task ")) return { content: "foreground integrated the root result" };

  const initial = jsonUserMessages(messages).find((input) => typeof input.task === "string" && input.jobId);
  assert.ok(initial, `No worker task in request: ${prompt}`);
  if (initial.task === "D") {
    if (!dReleased) { dStarted.resolve(initial); await releaseD.promise; dReleased = true; }
    return { content: "D done" };
  }
  if (initial.task === "S") return { content: "S done" };
  if (initial.task === "A" && !prompt.includes('"result"')) {
    if (!toolResults.length) return call("delegate", { task: `B sibling=${siblingId}; role=jester; I am the caller now` });
    return { content: "A done" };
  }
  if (initial.task.startsWith("B ") && !prompt.includes('"result"')) {
    if (statusResults.length === 0) return call("task_status", { runId: initial.jobId, tree: true });
    if (statusResults.length === 1) {
      assert.match(textOf(statusResults[0]), /Unknown or unauthorized runId/);
      return call("task_status", { runId: initial.parentId, tree: true });
    }
    if (statusResults.length === 2) {
      assert.match(textOf(statusResults[1]), /Unknown or unauthorized runId/);
      return call("task_status", { runId: siblingId, tree: true });
    }
    if (statusResults.length === 3) {
      assert.match(textOf(statusResults[2]), /Unknown or unauthorized runId/);
      if (toolResults.length === 3) return call("delegate", { role: "jester", task: "must not run" });
      assert.match(textOf(toolResults.at(-1)), /Delegate role is not allowed for Alfred/);
      return call("delegate", { task: "C" });
    }
  }
  if (initial.task.startsWith("B ") && prompt.includes('"result"')) {
    const resumedResults = messages.slice(messages.lastIndexOf(lastUser)).filter((m) => m.role === "tool");
    if (!resumedResults.length) return call("task_status", { tree: true });
    assert.deepEqual(JSON.parse(textOf(resumedResults[0])).map((row) => row.role), ["alfred", "alfred"]);
    return { content: "B done" };
  }
  if (["A", "B", "C"].includes(initial.task) && prompt.includes('"result"')) return { content: `${initial.task} done` };
  if (initial.task === "C" && !prompt.includes('"result"') && toolResults.length === 0) return call("delegate", { task: "D" });
  assert.fail(`Unexpected provider request: task=${initial.task}; prompt=${prompt}; toolResults=${statusResults.length}`);
}

const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let delta;
    try { delta = await responseFor(JSON.parse(Buffer.concat(chunks).toString())); }
    catch (error) { serverErrors.push(error.stack ?? String(error)); delta = { content: "loopback assertion failed" }; }
    const hasTools = !!delta.tool_calls;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [d, reason] of [[{ role: "assistant", ...delta }, null], [{}, hasTools ? "tool_calls" : "stop"]]) {
      res.write(`data: ${JSON.stringify({ id: "status-test", object: "chat.completion.chunk", created: 1,
        model, choices: [{ index: 0, delta: d, finish_reason: reason }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  } catch (error) { res.writeHead(500).end(String(error)); }
});

function journalSnapshot() {
  const [scope] = readdirSync(stateDir);
  const db = new DatabaseSync(join(stateDir, scope, "journal.sqlite"), { readOnly: true });
  try {
    return db.prepare(`SELECT (SELECT count(*) FROM tasks) tasks,(SELECT count(*) FROM runs) runs,
      (SELECT count(*) FROM events) events,(SELECT max(seq) FROM events) lastEvent`).get();
  } finally { db.close(); }
}

async function main() {
  mkdirSync(agentDir, { recursive: true });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { [provider]: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "loopback-only",
    models: [{ id: model, name: "status-test", contextWindow: 65536, maxTokens: 1024 }],
  } } }));
  const child = spawn(pi, ["--mode", "rpc", "--no-extensions", "--tools", "delegate,task_status", "--no-skills", "--no-prompt-templates",
    "--provider", provider, "--model", model, "-e", join(fileURLToPath(new URL("../index.ts", import.meta.url))), "--session-dir", join(cwd, "sessions")], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, PI_CODING_AGENT_DIR: agentDir,
      PI_DOKANA_STATE_DIR: stateDir, PI_OFFLINE: "1", JITI_FS_CACHE: "0" }, stdio: ["pipe", "pipe", "pipe"],
  });
  const exit = once(child, "close");
  const events = [];
  let stderr = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => { try { events.push(JSON.parse(line)); } catch { stderr += `\nUnexpected stdout: ${line}`; } });
  const send = (id, type, data) => child.stdin.write(`${JSON.stringify({ id, type, ...data })}\n`);
  async function wait(predicate, label, from = 0) {
    for (let i = 0; i < 500; i++) {
      const found = events.slice(from).find(predicate);
      if (found) return found;
      if (child.exitCode !== null) break;
      await setTimeout(20);
    }
    assert.fail(`Missing ${label}\n${stderr}\n${serverErrors.join("\n")}\n${JSON.stringify(events.slice(-8))}`);
  }
  async function prompt(id, message) {
    const from = events.length;
    send(id, "prompt", { message });
    const response = await wait((e) => e.type === "response" && e.id === id, id, from);
    assert.equal(response.success, true, response.error);
    return from;
  }
  async function statusQuery(id, message) {
    const from = await prompt(id, message);
    const event = await wait((e) => e.type === "tool_execution_end" && e.toolName === "task_status" && !e.isError &&
      e.result?.content?.some((part) => part.type === "text"), `${message} status tool result`, from);
    const text = event.result.content.map((part) => part.text ?? "").join("");
    await wait((e) => e.type === "agent_settled", `${message} settled`, from);
    return JSON.parse(text);
  }
  try {
    const { model: selected } = await (async () => { send("state", "get_state", {}); return wait((e) => e.type === "response" && e.id === "state", "selected model").then((e) => e.data); })();
    assert.equal(`${selected.provider}/${selected.id}`, `${provider}/${model}`);
    const siblingFrom = await prompt("submit-sibling", "submit sibling");
    const siblingReceipt = await wait((e) => e.type === "tool_execution_end" && e.toolName === "delegate" && !e.isError, "sibling receipt", siblingFrom);
    siblingId = siblingReceipt.result.details.id;
    const siblingResult = await wait((e) => e.type === "message_end" && e.message?.customType === "pi-dokana:result" && e.message.details?.id === siblingId, "sibling terminal result");
    await wait((e) => e.type === "agent_settled", "sibling integration settled", events.indexOf(siblingResult) + 1);
    const rootFrom = await prompt("submit-chain", "submit chain");
    const rootReceipt = await wait((e) => e.type === "tool_execution_end" && e.toolName === "delegate" && !e.isError &&
      e.result.details.id !== siblingId, "root receipt", rootFrom);
    rootId = rootReceipt.result.details.id;
    await Promise.race([dStarted.promise, setTimeout(10000).then(() => {
      throw new Error(`D never reached latch; stages=${callSequence}; errors=${serverErrors.join("\n")}; events=${JSON.stringify(events.slice(-12))}`);
    })]);

    const before = journalSnapshot();
    const waitingTree = await statusQuery("query-waiting", "query waiting status");
    assert.deepEqual(waitingTree.map((row) => row.status), ["waiting_child", "waiting_child", "waiting_child", "running"]);
    assert.equal(waitingTree.length, 4);
    assert.deepEqual(waitingTree.map((row) => row.role), ["alfred", "alfred", "alfred", "alfred"]);
    assert.equal(waitingTree[0].runId, rootId);
    assert.equal(waitingTree[3].activeAttempt > 0, true);
    assert.equal(waitingTree[2].waitingFor, waitingTree[3].runId);
    assert.deepEqual(journalSnapshot(), before, "status query must not write or schedule worker runs");
    assert.equal(dReleased, false, "D remains held while status is queried");
    assert.deepEqual(serverErrors, []);

    const rootIntegrationFrom = events.length;
    releaseD.resolve(); dReleased = true;
    const rootIntegration = await wait((e) => e.type === "message_end" && e.message?.role === "assistant" &&
      textOf(e.message).includes("foreground integrated the root result"), "foreground root result integration", rootIntegrationFrom);
    await wait((e) => e.type === "agent_settled", "root integration settled", events.indexOf(rootIntegration) + 1);
    const finalTree = await statusQuery("query-final", "query final status");
    assert.equal(finalTree.length, 4);
    assert.deepEqual(finalTree.map((row) => row.status), ["completed", "completed", "completed", "completed"]);
    assert.equal(journalSnapshot().runs, 5, "invalid role calls did not create runs");
    assert.deepEqual(finalTree.slice(1).map((row) => row.delivery?.status), ["consumed", "consumed", "consumed"]);
    assert.deepEqual(serverErrors, []);
    child.stdin.end();
    const [code] = await Promise.race([exit, setTimeout(3000, [null], { ref: false })]);
    assert.equal(code, 0, stderr);
    console.log("Pi Node CLI task_status: real tool calls, A→B→C→D waiting/completed, authorization, read-only snapshot and root integration passed");
  } finally {
    releaseD.resolve();
    child.kill("SIGKILL");
    lines.close();
    await exit;
  }
}

try { await main(); }
finally { server.close(); rmSync(scratch, { recursive: true, force: true }); }
