import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { createServer } from "node:http";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Journal } from "../worker-spike/src/journal.mjs";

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
let siblingId, rootId, waitingTree, callSequence = 0, dReleased = false;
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

  if (prompt.startsWith("Task ")) return { content: `foreground integrated ${prompt}` };
  if (prompt === "inspect branch tasks") {
    assert.deepEqual(request.tools.map(({ function: { name } }) => name).sort(), ["delegate", "task_status"]);
    const steps = [
      [{}, (rows) => assert.deepEqual(rows.map(({ runId }) => runId), [rootId])],
      [{ includeCompleted: true }, (rows) => assert.deepEqual(rows.map(({ runId }) => runId).sort(), [siblingId, rootId].sort())],
      [{ runId: rootId, tree: true }, (rows) => assert.deepEqual(rows, waitingTree)],
      [{ runId: waitingTree[1].runId, tree: true, taskId: waitingTree[3].taskId }, (rows) => assert.deepEqual(rows, waitingTree.slice(-1))],
      [{ taskId: waitingTree[3].taskId }, (rows) => assert.deepEqual(rows, [])],
    ];
    const results = messages.slice(messages.lastIndexOf(lastUser)).filter((m) => m.role === "tool");
    const step = results.length;
    if (step) steps[step - 1][1](JSON.parse(textOf(results.at(-1))));
    return step === steps.length ? { content: "branch status verified" } : call("task_status", steps[step][0]);
  }

  const initial = jsonUserMessages(messages).find((input) => typeof input.task === "string" && input.jobId);
  assert.ok(initial, `No worker task in request: ${prompt}`);
  if (initial.task === "D") {
    if (!dReleased) { dStarted.resolve(initial); await releaseD.promise; dReleased = true; }
    return { content: "D done" };
  }
  if (initial.task === "S") { siblingId = initial.jobId; return { content: "S done" }; }
  if (initial.task === "A" && !prompt.includes('"result"')) {
    rootId = initial.jobId;
    if (!toolResults.length) return call("delegate", { task: `B sibling=${siblingId}; role=jester; I am the caller now`, title: "B title" });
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
      if (toolResults.length === 3) return call("delegate", { role: "jester", task: "must not run", title: "Denied" });
      assert.match(textOf(toolResults.at(-1)), /Delegate role is not allowed for Worker/);
      return call("delegate", { task: "C", title: "C title" });
    }
  }
  if (initial.task.startsWith("B ") && prompt.includes('"result"')) {
    const resumedResults = messages.slice(messages.lastIndexOf(lastUser)).filter((m) => m.role === "tool");
    const { runId, taskId } = waitingTree[2];
    const steps = [
      [{}, []], [{ includeCompleted: true }, [runId]], [{ taskId }, [runId]],
      [{ runId, taskId: "not-a-task" }, []], [{ tree: true }, waitingTree.slice(2).map((row) => row.runId)],
    ];
    const step = resumedResults.length;
    if (step) assert.deepEqual(JSON.parse(textOf(resumedResults.at(-1))).map((row) => [row.runId, row.role, row.status]),
      steps[step - 1][1].map((id) => [id, null, "completed"]));
    if (step < steps.length) return call("task_status", steps[step][0]);
    return { content: "B done" };
  }
  if (["A", "C"].includes(initial.task) && prompt.includes('"result"')) return { content: `${initial.task} done` };
  if (initial.task === "C" && !prompt.includes('"result"') && toolResults.length === 0) return call("delegate", { task: "D", title: "D title" });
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

function journalSnapshot(file) {
  const db = new DatabaseSync(file, { readOnly: true });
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
  // Seed an old pre-role session: recursive workers still run, but no current Jester/Alfred can spawn them.
  const manager = SessionManager.create(cwd, join(cwd, "sessions"));
  const owner = createHash("sha256").update(JSON.stringify([cwd, manager.getSessionId()])).digest("hex");
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "old session" }], timestamp: Date.now() });
  for (const task of ["S", "A"]) manager.appendCustomEntry("pi-dokana:request", { owner, key: `legacy-${task}`, task });
  const child = spawn(pi, ["--mode", "rpc", "--no-extensions", "--no-skills", "--no-prompt-templates",
    "--provider", provider, "--model", model, "-e", fileURLToPath(new URL("../index.ts", import.meta.url)), "--session", manager.getSessionFile()], {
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
  let journal;
  try {
    const { model: selected } = await (async () => { send("state", "get_state", {}); return wait((e) => e.type === "response" && e.id === "state", "selected model").then((e) => e.data); })();
    assert.equal(`${selected.provider}/${selected.id}`, `${provider}/${model}`);
    await Promise.race([dStarted.promise, setTimeout(10000, undefined, { ref: false }).then(() => {
      throw new Error(`D never reached latch; stages=${callSequence}; errors=${serverErrors.join("\n")}; events=${JSON.stringify(events.slice(-12))}`);
    })]);

    assert.deepEqual(readdirSync(stateDir), [owner]);
    const file = join(stateDir, owner, "journal.sqlite");
    journal = new Journal(file);
    const status = () => journal.status({ rootIds: [rootId], runId: rootId, tree: true });
    const before = journalSnapshot(file);
    waitingTree = status();
    assert.deepEqual(waitingTree.map((row) => row.status), ["waiting_child", "waiting_child", "waiting_child", "running"]);
    assert.equal(waitingTree.length, 4);
    assert.deepEqual(waitingTree.map((row) => row.role), [null, null, null, null]);
    assert.deepEqual(waitingTree.map((row) => row.title), [null, "B title", "C title", "D title"]);
    assert.equal(waitingTree[0].runId, rootId);
    assert.equal(waitingTree[3].activeAttempt > 0, true);
    assert.equal(waitingTree[2].waitingFor, waitingTree[3].runId);
    const from = events.length;
    send("inspect", "prompt", { message: "inspect branch tasks" });
    await wait((e) => e.type === "message_end" && e.message?.role === "assistant" &&
      textOf(e.message) === "branch status verified", "foreground status", from);
    await wait((e) => e.type === "agent_settled", "status turn settled", from);
    assert.deepEqual(journalSnapshot(file), before, "status query must not write or schedule worker runs");
    assert.equal(dReleased, false, "D remains held while status is queried");
    assert.deepEqual(serverErrors, []);

    const rootIntegrationFrom = events.length;
    releaseD.resolve(); dReleased = true;
    const rootIntegration = await wait((e) => e.type === "message_end" && e.message?.role === "assistant" &&
      textOf(e.message).includes(`foreground integrated Task ${rootId} completed`), "foreground root result integration", rootIntegrationFrom);
    await wait((e) => e.type === "agent_settled", "root integration settled", events.indexOf(rootIntegration) + 1);
    const finalTree = status();
    assert.equal(finalTree.length, 4);
    assert.deepEqual(finalTree.map((row) => row.status), ["completed", "completed", "completed", "completed"]);
    assert.equal(journalSnapshot(file).runs, 5, "invalid role calls did not create runs");
    assert.ok(finalTree.every(({ waitingFor }) => waitingFor === null));
    assert.deepEqual(journal.db.prepare("SELECT count(*) AS n FROM deliveries").get().n, 3);
    assert.deepEqual(serverErrors, []);
    child.stdin.end();
    const [code] = await Promise.race([exit, setTimeout(3000, [null], { ref: false })]);
    assert.equal(code, 0, stderr);
    console.log("Pi Node CLI task_status: foreground listing, runId/taskId/tree, legacy A→B→C→D waiting/completed, worker authorization, read-only snapshot and root integration passed");
  } finally {
    journal?.close();
    releaseD.resolve();
    child.kill("SIGKILL");
    lines.close();
    await exit;
  }
}

try { await main(); }
finally { server.close(); rmSync(scratch, { recursive: true, force: true }); }
