import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

assert.ok(process.argv[2], 'Usage: node runtime/host-cli-test.mjs "$(command -v pi)"');
const pi = resolve(process.argv[2]);
const repo = fileURLToPath(new URL("../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "dokana-cli-"));
const extension = join(scratch, "standalone-extension");
const entry = join(extension, "index.ts");
const probe = join(scratch, "probe.ts");
const provider = "kimi-coding", model = "k3-256k-dokana-test";
const childRoles = ["oracle", "explorer", "low-worker"];
const titleFor = (role) => role === "alfred" ? "Root title" : `${role} title`;
const childResults = ["oracle evidence", "explorer evidence", "low worker implemented"];
const rootResult = `Alfred loopback result: ${childResults.join("; ")}`;
const runIds = {};
const releaseExplorer = Promise.withResolvers();
let liveTree, completedRoot;
const stages = [], serverErrors = [];
const textOf = ({ content } = {}) => typeof content === "string" ? content : (content ?? []).map(({ text }) => text).join("");
const jesterTools = ["delegate", "task_status"];
const codingTools = ["bash", "edit", "find", "grep", "ls", "read", "task_status", "write"];
const readTools = ["find", "grep", "ls", "read", "task_status"];
const toolsByRole = { alfred: [...codingTools, "delegate"].sort(), oracle: readTools,
  explorer: ["bash", ...readTools], "low-worker": codingTools };
const display = { alfred: "Alfred", oracle: "Oracle", explorer: "Explorer", "low-worker": "Low Worker" };
const call = (id, name, args) => ({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
const onPath = (...names) => names.some((name) => spawnSync(name, ["--version"], {
  env: { PATH: process.env.PATH }, timeout: 2000,
}).status === 0);
const hasRg = onPath("rg"), hasFd = onPath("fd", "fdfind");
const loopbackCwd = join(scratch, "loopback");
// Use an absolute scratch path for mutations even if worker cwd handling regresses.
const written = join(loopbackCwd, "fixtures", "written.txt");
const read = ["read", { path: "fixtures/fixture.txt" }, (text) => assert.match(text, /dokana scratch fixture/)];
const statusEmpty = ["task_status", { tree: true }, (text) => assert.deepEqual(JSON.parse(text), [])];
const deny = (name, args, pattern = /not found|unknown tool/i) => [name, args, (text) => assert.match(text, pattern), true];
const forbiddenDelegate = deny("delegate", { task: "must not run", title: "Denied", role: "oracle" });
const forbiddenEdit = deny("edit", { path: written, edits: [{ oldText: "after edit", newText: "forbidden edit" }] });
const forbiddenWrite = deny("write", { path: written, content: "forbidden write\n" });
const calls = { alfred: [
  ["bash", { command: "printf 'dokana bash ran\\n'; pwd -P", timeout: 2 },
    (text) => assert.equal(text.trim(), `dokana bash ran\n${realpathSync(loopbackCwd)}`)],
  read,
  ["write", { path: written, content: "before edit\n" }, (text) => {
    assert.match(text, /Successfully wrote/);
    assert.equal(readFileSync(written, "utf8"), "before edit\n");
  }],
  ["edit", { path: written, edits: [{ oldText: "before edit", newText: "after edit" }] }, (text) => {
    assert.match(text, /Successfully replaced/);
    assert.equal(readFileSync(written, "utf8"), "after edit\n");
  }],
  // PI_OFFLINE prevents downloading helpers. Without one, require the actual built-in's dependency error.
  ["grep", { path: "fixtures", pattern: "after edit" }, (text) => assert.match(text,
    hasRg ? /written\.txt:1: after edit/ : /ripgrep \(rg\) is not available and could not be downloaded/)],
  ["find", { path: "fixtures", pattern: "fixture.txt" }, (text) => {
    if (hasFd) assert.equal(text.trim(), "fixture.txt");
    else assert.match(text, /fd is not available and could not be downloaded/);
  }],
  ["ls", { path: "fixtures" }, (text) => assert.deepEqual(text.trim().split("\n").sort(), ["fixture.txt", "written.txt"])],
  statusEmpty,
  ...["deep-worker", "jester", "alfred"].map((role) =>
    deny("delegate", { task: "must not run", title: "Denied", role }, /Delegate role is not allowed for Alfred/)),
  deny("delegate", { task: "must not run", title: "Denied" }, /delegate requires an explicit role/),
], oracle: [read, statusEmpty, deny("bash", { command: "printf 'must not run'" }), forbiddenEdit, forbiddenWrite, forbiddenDelegate],
explorer: [read, ["bash", { command: "pwd -P", timeout: 2 }, (text) => assert.equal(text.trim(), realpathSync(loopbackCwd))],
  statusEmpty, forbiddenEdit, forbiddenWrite, forbiddenDelegate],
"low-worker": [["edit", { path: written, edits: [{ oldText: "after edit", newText: childResults[2] }] }, (text) => {
  assert.match(text, /Successfully replaced/);
  assert.equal(readFileSync(written, "utf8"), `${childResults[2]}\n`);
}], statusEmpty, forbiddenDelegate] };
const toolStage = (role, [name, args, , denied]) => `${role} ${denied ? "denied " : ""}${name}` +
  (role === "alfred" && denied ? ` (${args.role ?? "omitted role"})` : "");

function checkTree(text, roles) {
  const rows = JSON.parse(text);
  assert.deepEqual(rows.map(({ role, runId, parentId, title, status }) => [role, runId, parentId, title, status]),
    roles.map((role) => [role, runIds[role], role === "alfred" ? null : runIds.alfred, titleFor(role), "completed"]));
  for (const row of rows) {
    assert.deepEqual(Object.keys(row).sort(), ["taskId", "runId", "parentId", "role", "title", "status", "activeAttempt", "createdAt", "waitingFor", "recentEvents"].sort());
    for (const event of row.recentEvents) assert.deepEqual(Object.keys(event).sort(), ["at", "kind"]);
  }
}

function tryCalls(role, results) {
  const script = calls[role];
  const step = results.length;
  assert.ok(step <= script.length);
  if (step) {
    script[step - 1][2](textOf(results.at(-1)));
    stages.push(toolStage(role, script[step - 1]));
  }
  if (step < script.length) return call(`${role}_${step}`, ...script[step].slice(0, 2));
}

function assignChild(index) {
  const role = childRoles[index];
  stages.push(`alfred assigns ${role}`);
  // Some providers reuse call IDs across turns. These must still create distinct children.
  return call("reused_child_call", "delegate", { task: `child ${role}`, title: ` ${titleFor(role)} `, role });
}

async function responseFor({ messages, tools, model: modelId }) {
  const user = messages.findLast(({ role }) => role === "user");
  const firstUser = messages.find(({ role }) => role === "user");
  const text = textOf(user);
  const foreground = !text.startsWith("{");
  const initial = foreground ? undefined : JSON.parse(textOf(firstUser));
  const workerRole = initial?.task === "root input" ? "alfred" : initial?.task.split(" ").at(-1);
  assert.equal(modelId, workerRole === "alfred" ? "alfred-test" : model);
  assert.deepEqual((tools ?? []).map((tool) => tool.function.name).sort(), foreground ? jesterTools : toolsByRole[workerRole]);
  assert.match(textOf(messages.find(({ role }) => role === "system")), new RegExp(`You are ${foreground ? "Jester" : display[workerRole]}`));
  const results = messages.slice(messages.lastIndexOf(user)).filter(({ role }) => role === "tool");
  if (text === "complete a separate root") return call("prior_call", "delegate", { role: "alfred", task: "prior alfred", title: "Prior root" });
  if (initial?.task === "prior alfred") return { content: "prior root done" };
  if (text.endsWith(" completed:\nprior root done")) return { content: "prior result integrated" };
  if (text === "inspect active tasks") {
    const child = liveTree.at(-1);
    const steps = [[{}, [liveTree[0]]], [{ includeCompleted: true }, [completedRoot, liveTree[0]]], [{ runId: runIds.alfred, tree: true }, liveTree],
      [{ runId: runIds.alfred, tree: true, taskId: child.taskId }, [child]], [{ taskId: child.taskId }, []]];
    if (results.length) {
      const rows = JSON.parse(textOf(results.at(-1)));
      for (const row of rows) {
        assert.equal(row.waitingFor, row.runId === runIds.alfred ? child.runId : null);
        if (row.status === "running") assert.ok(row.activeAttempt > 0);
      }
      assert.deepEqual(rows.map(({ runId, taskId, role, status }) => ({ runId, taskId, role, status })), steps[results.length - 1][1]);
    }
    return results.length === steps.length ? { content: "live status verified" } : call(`live_${results.length}`, "task_status", steps[results.length][0]);
  }
  if (text === "answer directly") { stages.push("direct"); return { content: "loopback direct answer" }; }
  if (text === "please delegate this to Alfred") {
    const schema = tools.find(({ function: { name } }) => name === "delegate").function.parameters;
    assert.ok(schema.required.includes("title"));
    const { minLength, maxLength, type, description } = schema.properties.title;
    assert.deepEqual([minLength, maxLength, type], [1, 60, "string"]);
    assert.match(description, /title for task status/);
    stages.push("Jester delegates");
    return call("root_call", "delegate", { task: "  root input  ", title: ` ${titleFor("alfred")} `, role: "alfred" });
  }
  if (text.startsWith("check session status")) {
    const runId = text.split(" ").at(-1);
    const completed = runId === "empty" ? [] : [[runId, "completed"]];
    const steps = [[{}, []], [{ includeCompleted: true }, completed.length ? [[completedRoot.runId, "completed"], ...completed] : []]];
    if (completed.length) steps.push([{ runId }, completed], [{ runId, taskId: "not-a-task" }, []]);
    const step = results.length;
    if (step) assert.deepEqual(JSON.parse(textOf(results.at(-1))).map(({ runId, status }) => [runId, status]), steps[step - 1][1]);
    if (step < steps.length) return call(`session_status_${step}`, "task_status", steps[step][0]);
    return { content: `verified: ${text}` };
  }
  if (text.startsWith("Task ")) {
    assert.ok(text.endsWith(`completed:\n${rootResult}`), text);
    assert.equal(text.split(" ")[1], runIds.alfred);
    const receipt = messages.find(({ role, tool_call_id }) => role === "tool" && tool_call_id === "root_call");
    assert.equal(textOf(receipt), `Task accepted: ${text.split(" ")[1]}`);
    if (!results.length) return call("jester_tree", "task_status", { runId: runIds.alfred, tree: true });
    checkTree(textOf(results[0]), ["alfred", ...childRoles]);
    stages.push("Jester three-level tree and integration");
    return { content: `foreground incorporated: ${rootResult}` };
  }
  assert.doesNotMatch(JSON.stringify(messages), /please delegate this to Alfred/);
  runIds[workerRole] ??= initial.jobId;
  assert.equal(initial.jobId, runIds[workerRole]);
  assert.equal(initial.parentId, workerRole === "alfred" ? null : runIds.alfred);
  if (workerRole !== "alfred") {
    if (workerRole === "explorer" && !results.length) {
      await releaseExplorer.promise;
      for (const runId of [initial.jobId, initial.parentId, runIds.oracle, completedRoot.runId]) {
        calls.explorer.push(deny("task_status", { runId, tree: true }, /Unknown or unauthorized runId/));
      }
    }
    assert.equal(initial.task, `child ${workerRole}`);
    assert.equal(readFileSync(written, "utf8"), workerRole === "low-worker" && results.length ? `${childResults[2]}\n` : "after edit\n");
    return tryCalls(workerRole, results) ?? { content: childResults[childRoles.indexOf(workerRole)] };
  }
  if (user === firstUser) return tryCalls("alfred", results) ?? assignChild(0);

  const deliveries = messages.filter((m) => m.role === "user" && m !== firstUser);
  const seen = childRoles.slice(0, deliveries.length);
  assert.deepEqual(deliveries.map((m) => JSON.parse(textOf(m))), seen.map((role, i) => ({
    type: "completed", jobId: runIds[role], parentId: runIds.alfred, result: childResults[i], error: null,
  })));
  if (!results.length) return call(`alfred_tree_${seen.length}`, "task_status", { tree: true });
  checkTree(textOf(results[0]), seen);
  if (seen.length === 1) {
    const [{ taskId, runId }] = JSON.parse(textOf(results[0]));
    const filters = [[{}, []], [{ includeCompleted: true }, [runId]], [{ taskId }, [runId]], [{ runId, taskId: "unknown" }, []]];
    const step = results.length - 1;
    if (step) assert.deepEqual(JSON.parse(textOf(results.at(-1))).map(row => row.runId), filters[step - 1][1]);
    if (step < filters.length) return call(`worker_filter_${step}`, "task_status", filters[step][0]);
  }
  stages.push(`alfred consumes ${seen.at(-1)}`);
  return seen.length === childRoles.length ? { content: rootResult } : assignChild(seen.length);
}

function checkJournal() {
  const state = join(loopbackCwd, "state");
  const scope = readdirSync(state).find((dir) => readdirSync(join(state, dir)).includes("nodes"));
  const db = new DatabaseSync(join(state, scope, "journal.sqlite"), { readOnly: true });
  try {
    const runs = db.prepare("SELECT runs.*, tasks.title FROM runs JOIN tasks ON tasks.id=runs.task_id ORDER BY runs.rowid").all();
    const prior = runs.shift();
    assert.deepEqual([prior.id, prior.role, prior.parent_id, prior.state, prior.title], [completedRoot.runId, "alfred", null, "completed", "Prior root"]);
    assert.deepEqual(runs.map(({ id, role, parent_id, state, title }) => [id, role, parent_id, state, title]),
      ["alfred", ...childRoles].map((role) => [runIds[role], role, role === "alfred" ? null : runIds.alfred, "completed", titleFor(role)]));
    const delivered = db.prepare("SELECT event FROM deliveries ORDER BY rowid").all().map(({ event }) => JSON.parse(event));
    assert.deepEqual(delivered.map(({ jobId, result }) => [jobId, result]), childRoles.map((role, i) => [runIds[role], childResults[i]]));
    const attempts = db.prepare("SELECT run_id, payload FROM events WHERE kind='attempt_started' ORDER BY seq").all();
    assert.deepEqual(attempts.map(({ run_id, payload }) => [run_id, JSON.parse(payload).childId]),
      [[prior.id, null], [runIds.alfred, null], ...childRoles.flatMap((role) => [[runIds[role], null], [runIds.alfred, runIds[role]]])]);
    for (const { role, session_file } of runs) {
      const entries = readFileSync(session_file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
      assert.equal(entries.find(e => e.type === "thinking_level_change")?.thinkingLevel, role === "alfred" ? "high" : "off");
      const denied = entries.map(({ message }) => message).filter((m) => m?.role === "toolResult" && m.isError);
      assert.deepEqual(denied.map(({ toolName }) => toolName), calls[role].filter((step) => step[3]).map(([name]) => name));
      const injected = entries.filter(({ type }) => type === "custom_message");
      assert.deepEqual(injected.map(({ customType }) => customType), role === "alfred" ?
        ["worker.task", ...childRoles.map(() => "worker.event")] : ["worker.task"]);
      if (role === "alfred") assert.deepEqual(injected.slice(1).map(({ details }) => details), delivered);
    }
  } finally { db.close(); }
}

const server = createServer(async (req, res) => {
  try {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    let delta;
    try { delta = await responseFor(JSON.parse(Buffer.concat(parts).toString())); }
    catch (error) { serverErrors.push(error.message); delta = { content: "loopback protocol assertion failed" }; }
    const tool = !!delta.tool_calls;
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const [d, reason] of [[{ role: "assistant", ...delta }, null], [{}, tool ? "tool_calls" : "stop"]]) {
      res.write(`data: ${JSON.stringify({ id: "completion-local", object: "chat.completion.chunk", created: 1,
        model, choices: [{ index: 0, delta: d, finish_reason: reason }] })}\n\n`);
    }
    res.end("data: [DONE]\n\n");
  } catch (error) { res.writeHead(500).end(String(error)); }
});

async function rpc(name, args, action, expectedScopes = 1) {
  const cwd = join(scratch, name);
  const agent = join(cwd, "agent");
  const state = join(cwd, "state");
  mkdirSync(agent, { recursive: true });
  mkdirSync(join(cwd, "fixtures"));
  writeFileSync(join(cwd, "fixtures", "fixture.txt"), "dokana scratch fixture\n");
  if (args.length) writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { [provider]: {
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "local-test-placeholder",
    models: ["k3-256k", model, "alfred-test"].map((id) => ({ id, name: id, reasoning: true, contextWindow: 262144, maxTokens: 512 })),
  } } }));
  if (args.length) writeFileSync(join(cwd, ".pi-dokana.toml"),
    `[agents.jester]\nmodel="${provider}/${model}"\nthinking="medium"\n[agents.alfred]\nmodel="${provider}/alfred-test"\nthinking="high"`);
  const child = spawn(pi, ["--mode", "rpc", "--no-extensions", "--no-skills", "--no-prompt-templates",
    "-e", entry, "-e", probe, ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, PI_CODING_AGENT_DIR: agent,
      PI_DOKANA_CONFIG: "", PI_DOKANA_STATE_DIR: state, PI_OFFLINE: "1", JITI_FS_CACHE: "0" },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const exit = once(child, "close");
  let stderr = "";
  const events = [];
  child.stderr.setEncoding("utf8").on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => { try { events.push(JSON.parse(line)); } catch { stderr += `\nUnexpected stdout: ${line}`; } });
  const send = (id, type, data) => child.stdin.write(`${JSON.stringify({ id, type, ...data })}\n`);
  async function wait(find, label) {
    for (let i = 0; i < 350; i++) {
      const match = events.find(find);
      if (match) return match;
      if (child.exitCode !== null) break;
      await setTimeout(20);
    }
    assert.fail(`${name}: missing ${label}\n${stderr}\n${serverErrors.join("\n")}\n${JSON.stringify(events.slice(-8))}`);
  }
  const response = async (id, type, data) => {
    send(id, type, data);
    const event = await wait((event) => event.type === "response" && event.id === id, id);
    assert.equal(event.success, true, event.error);
    return event.data;
  };
  try {
    await action({ response, wait });
    assert.equal(readdirSync(state).length, expectedScopes);
    assert.doesNotMatch(stderr, /failed to load extension|extension error/i);
    child.stdin.end();
    const [code] = await Promise.race([exit, setTimeout(3000, [null], { ref: false })]);
    assert.equal(code, 0, stderr);
  } catch (error) {
    if (stderr) console.error(stderr);
    throw error;
  } finally {
    child.kill("SIGKILL");
    lines.close();
    await exit;
  }
}

try {
  // Only the TOML parser is local; Pi supplies the SDK.
  cpSync(join(repo, "node_modules/smol-toml"), join(extension, "node_modules/smol-toml"), { recursive: true });
  for (const file of ["index.ts", "runtime/config.mjs", "runtime/roles.mjs", "runtime/host.mjs", "runtime/host-node.mjs", "runtime/pool.mjs", "runtime/journal.mjs"]) {
    const target = join(extension, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repo, file), target);
  }
  writeFileSync(probe, `export default function (pi) {
    pi.registerCommand("dokana-probe", { handler: (probe) => {
      pi.appendEntry("dokana-probe:tools", { probe, tools: pi.getActiveTools(), node: process.versions.node, bun: process.versions.bun });
    } });
  }`);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const checkTools = async ({ response, wait }, probe = "startup") => {
    await response(probe, "prompt", { message: `/dokana-probe ${probe}` });
    const event = await wait((event) => event.entry?.customType === "dokana-probe:tools" && event.entry.data.probe === probe, "active tools");
    assert.deepEqual(event.entry.data.tools, jesterTools);
    assert.ok(event.entry.data.node && !event.entry.data.bun, JSON.stringify(event.entry.data));
  };
  await rpc("no-model", [], async (rpc) => {
    const { model } = await rpc.response("state", "get_state");
    assert.ok(!model || model.api === "unknown", JSON.stringify(model));
    await checkTools(rpc);
    const { commands } = await rpc.response("commands", "get_commands");
    assert.ok(!commands.some(({ name }) => name === "alfred"), "/alfred must not be registered");
  });
  await rpc("loopback", ["--model", `${provider}/k3-256k`, "--thinking", "off"], async (rpc) => {
    const { model: selected, sessionFile, thinkingLevel } = await rpc.response("state", "get_state");
    assert.equal(thinkingLevel, "medium");
    assert.equal(`${selected.provider}/${selected.id}`, `${provider}/${model}`);
    assert.equal(selected.baseUrl, `http://127.0.0.1:${server.address().port}/v1`);
    await checkTools(rpc);
    await rpc.response("prior", "prompt", { message: "complete a separate root" });
    const priorReceipt = await rpc.wait(e => e.type === "tool_execution_end" && e.toolName === "delegate", "prior root receipt");
    const priorId = priorReceipt.result.details.id;
    await rpc.wait((e, i, events) => e.type === "agent_settled" && events.slice(0, i).some(x =>
      x.type === "message_end" && textOf(x.message) === "prior result integrated"), "prior root integrated");
    await rpc.response("delegate", "prompt", { message: "please delegate this to Alfred" });
    const intent = await rpc.wait((event) => event.entry?.customType === "pi-dokana:request" && event.entry.data.task === "root input", "persisted request");
    assert.equal(intent.entry.data.task, "root input");
    assert.equal(intent.entry.data.title, titleFor("alfred"));
    assert.equal(intent.entry.data.role, "alfred");
    const receipt = await rpc.wait((event) => event.type === "tool_execution_end" && event.toolName === "delegate" && event !== priorReceipt, "delegate receipt");
    assert.equal(receipt.isError, false);
    assert.equal(receipt.result.terminate, true);
    await rpc.wait(() => runIds.explorer, "Explorer started");
    const state = join(loopbackCwd, "state");
    const db = new DatabaseSync(join(state, readdirSync(state)[0], "journal.sqlite"), { readOnly: true });
    try {
      const version = () => db.prepare("PRAGMA data_version").get().data_version;
      const before = version();
      liveTree = db.prepare("SELECT id AS runId,task_id AS taskId,role,state AS status FROM runs ORDER BY rowid").all().map(row => ({ ...row }));
      completedRoot = liveTree.shift();
      assert.deepEqual([completedRoot.runId, completedRoot.role, completedRoot.status], [priorId, "alfred", "completed"]);
      assert.deepEqual(liveTree.map(row => [row.role, row.status]), [["alfred", "waiting_child"], ["oracle", "completed"], ["explorer", "running"]]);
      await rpc.response("inspect", "prompt", { message: "inspect active tasks" });
      await rpc.wait(event => event.type === "message_end" && textOf(event.message) === "live status verified", "live status");
      await rpc.wait((e, i, events) => e.type === "agent_settled" && events.slice(0, i).some(x => x.type === "message_end" && textOf(x.message) === "live status verified"), "inspection settled");
      assert.equal(version(), before, "status must not write to the journal");
    } finally { db.close(); releaseExplorer.resolve(); }
    const result = await rpc.wait((event, index, events) => {
      if (event.type !== "message_end" || event.message?.customType !== "pi-dokana:result" || event.message.details.id !== runIds.alfred) return false;
      assert.ok(events.slice(events.indexOf(receipt) + 1, index).some(({ type }) => type === "agent_settled"), "delivery must wait for the delegate turn to settle");
      return true;
    }, "pool result");
    assert.deepEqual(serverErrors, []);
    assert.equal(receipt.result.content[0].text, `Task accepted: ${result.message.details.id}`);
    assert.equal(receipt.result.details.id, result.message.details.id);
    assert.equal(result.message.details.key, intent.entry.data.key);
    assert.equal(result.message.details.state, "completed");
    assert.ok(result.message.content.endsWith(rootResult));
    await rpc.wait((event) => event.type === "message_end" && event.message?.role === "assistant" &&
      JSON.stringify(event.message.content).includes(`foreground incorporated: ${rootResult}`), "foreground integration turn");
    const settledCount = (count) => rpc.wait((event, index, events) => event.type === "agent_settled" &&
      events.slice(0, index + 1).filter(({ type }) => type === "agent_settled").length === count, `settled turn ${count}`);
    await settledCount(5);
    await rpc.response("direct", "prompt", { message: "answer directly" });
    await rpc.wait((event) => event.type === "message_end" && JSON.stringify(event.message).includes("loopback direct answer"), "direct answer");
    await settledCount(6);
    const checkStatus = async (expected) => {
      const message = `check session status ${expected}`;
      await rpc.response(`status-${expected}`, "prompt", { message });
      await rpc.wait((event) => event.type === "message_end" && textOf(event.message) === `verified: ${message}`, message);
    };
    assert.equal((await rpc.response("new", "new_session")).cancelled, false);
    await checkTools(rpc, "new-session");
    await checkStatus("empty");
    await settledCount(7);
    assert.equal((await rpc.response("resume", "switch_session", { sessionPath: sessionFile })).cancelled, false);
    await checkTools(rpc, "resumed-session");
    await checkStatus(result.message.details.id);
    await settledCount(8);
    assert.deepEqual(serverErrors, []);
  }, 2);
  checkJournal();
  assert.deepEqual(stages, ["Jester delegates", ...calls.alfred.map((step) => toolStage("alfred", step)),
    ...childRoles.flatMap((role) => [`alfred assigns ${role}`, ...calls[role].map((step) => toolStage(role, step)), `alfred consumes ${role}`]),
    "Jester three-level tree and integration", "direct"]);
  console.log(`Pi Node CLI (${provider}/${model}, loopback only): ${stages.join(" → ")}`);
  console.log("Same-branch active/completed root filtering and Explorer cross-root task_status denial passed");
  if (!hasRg) console.log("Alfred grep: offline dependency error verified (rg not on PATH)");
  if (!hasFd) console.log("Alfred find: offline dependency error verified (fd/fdfind not on PATH)");
} finally {
  releaseExplorer.resolve();
  server.close();
  rmSync(scratch, { recursive: true, force: true });
}
