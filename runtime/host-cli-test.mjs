import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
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
const rootResult = "Alfred loopback result";
const stages = [], serverErrors = [];
const textOf = ({ content } = {}) => typeof content === "string" ? content : (content ?? []).map(({ text }) => text).join("");
const jesterTools = ["delegate", "task_status"];
const workerTools = ["bash", "edit", "find", "grep", "ls", "read", "task_status", "write"];
const call = (id, name, args) => ({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] });
const onPath = (...names) => names.some((name) => spawnSync(name, ["--version"], {
  env: { PATH: process.env.PATH }, timeout: 2000,
}).status === 0);
const hasRg = onPath("rg"), hasFd = onPath("fd", "fdfind");
const loopbackCwd = join(scratch, "loopback");
// Use an absolute scratch path for mutations even if worker cwd handling regresses.
const written = join(loopbackCwd, "fixtures", "written.txt");
const calls = [
  ["bash", { command: "printf 'dokana bash ran\\n'; pwd -P", timeout: 2 },
    (text) => assert.equal(text.trim(), `dokana bash ran\n${realpathSync(loopbackCwd)}`)],
  ["read", { path: "fixtures/fixture.txt" }, (text) => assert.match(text, /dokana scratch fixture/)],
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
  ["task_status", { tree: true }, (text) => assert.deepEqual(JSON.parse(text), [])],
  ["delegate", { task: "must not run", role: "alfred" }, (text) => assert.match(text, /delegate.*not found|unknown tool/i)],
];
const toolStages = calls.map(([name]) => `Alfred ${name === "delegate" ? "denied delegate" : name}`);

function responseFor({ messages, tools, model: modelId }) {
  assert.equal(modelId, model);
  const user = messages.findLast(({ role }) => role === "user");
  const text = textOf(user);
  const foreground = !text.startsWith("{");
  assert.deepEqual((tools ?? []).map((tool) => tool.function.name).sort(), foreground ? jesterTools : workerTools);
  assert.match(textOf(messages.find(({ role }) => role === "system")), foreground ? /You are Jester/ : /You are Alfred/);
  if (text === "answer directly") { stages.push("direct"); return { content: "loopback direct answer" }; }
  if (text === "please delegate this to Alfred") {
    stages.push("Jester delegates");
    return call("root_call", "delegate", { task: "  root input  ", role: "alfred" });
  }
  if (text.startsWith("check session status")) {
    const result = messages.slice(messages.lastIndexOf(user)).find(({ role }) => role === "tool");
    if (!result) return call("session_status", "task_status", {});
    const rows = JSON.parse(textOf(result));
    const expected = text.endsWith("empty") ? [] : [[text.split(" ").at(-1), "completed"]];
    assert.deepEqual(rows.map(({ runId, status }) => [runId, status]), expected);
    return { content: `verified: ${text}` };
  }
  if (text.startsWith("Task ")) {
    stages.push("foreground integrates");
    assert.ok(text.endsWith(`completed:\n${rootResult}`), text);
    const receipt = messages.find(({ role, tool_call_id }) => role === "tool" && tool_call_id === "root_call");
    assert.equal(textOf(receipt), `Task accepted: ${text.split(" ")[1]}`);
    return { content: `foreground incorporated: ${rootResult}` };
  }
  assert.doesNotMatch(JSON.stringify(messages), /please delegate this to Alfred/);
  const input = JSON.parse(text);
  assert.equal(input.task, "root input");
  assert.equal(input.parentId, null);
  const results = messages.filter(({ role }) => role === "tool");
  const step = results.length;
  assert.ok(step <= calls.length);
  if (step) {
    calls[step - 1][2](textOf(results.at(-1)));
    stages.push(toolStages[step - 1]);
  }
  if (step === calls.length) return { content: rootResult };
  const [name, args] = calls[step];
  return call(`call_${step}`, name, args);
}

const server = createServer(async (req, res) => {
  try {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    let delta;
    try { delta = responseFor(JSON.parse(Buffer.concat(parts).toString())); }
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
    models: ["k3-256k", model].map((id) => ({ id, name: id, contextWindow: 262144, maxTokens: 512 })),
  } } }));
  const child = spawn(pi, ["--mode", "rpc", "--no-extensions", "--no-skills", "--no-prompt-templates",
    "-e", entry, "-e", probe, ...args], {
    cwd, env: { PATH: process.env.PATH, HOME: cwd, TMPDIR: cwd, PI_CODING_AGENT_DIR: agent,
      PI_DOKANA_STATE_DIR: state, PI_OFFLINE: "1", JITI_FS_CACHE: "0" },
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
  // Install nothing alongside the extension: prove the bundled Pi can supply the SDK itself.
  for (const file of ["index.ts", "runtime/roles.mjs", "runtime/host.mjs", "runtime/host-node.mjs", "worker-spike/runtime/pool.mjs", "worker-spike/src/journal.mjs"]) {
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
  await rpc("loopback", ["--model", `${provider}/${model}`], async (rpc) => {
    const { model: selected, sessionFile } = await rpc.response("state", "get_state");
    assert.equal(`${selected.provider}/${selected.id}`, `${provider}/${model}`);
    assert.equal(selected.baseUrl, `http://127.0.0.1:${server.address().port}/v1`);
    await checkTools(rpc);
    await rpc.response("delegate", "prompt", { message: "please delegate this to Alfred" });
    const intent = await rpc.wait((event) => event.entry?.customType === "pi-dokana:request", "persisted request");
    assert.equal(intent.entry.data.task, "root input");
    assert.equal(intent.entry.data.role, "alfred");
    const receipt = await rpc.wait((event) => event.type === "tool_execution_end" && event.toolName === "delegate", "delegate receipt");
    assert.equal(receipt.isError, false);
    assert.equal(receipt.result.terminate, true);
    const result = await rpc.wait((event, index, events) => {
      if (event.type !== "message_end" || event.message?.customType !== "pi-dokana:result") return false;
      assert.ok(events.slice(0, index).some(({ type }) => type === "agent_settled"), "delivery must wait for the delegate turn to settle");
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
    await settledCount(2);
    await rpc.response("direct", "prompt", { message: "answer directly" });
    await rpc.wait((event) => event.type === "message_end" && JSON.stringify(event.message).includes("loopback direct answer"), "direct answer");
    await settledCount(3);
    const checkStatus = async (expected) => {
      const message = `check session status ${expected}`;
      await rpc.response(`status-${expected}`, "prompt", { message });
      await rpc.wait((event) => event.type === "message_end" && textOf(event.message) === `verified: ${message}`, message);
    };
    assert.equal((await rpc.response("new", "new_session")).cancelled, false);
    await checkTools(rpc, "new-session");
    await checkStatus("empty");
    await settledCount(4);
    assert.equal((await rpc.response("resume", "switch_session", { sessionPath: sessionFile })).cancelled, false);
    await checkTools(rpc, "resumed-session");
    await checkStatus(result.message.details.id);
    await settledCount(5);
    assert.deepEqual(serverErrors, []);
  }, 2);
  assert.deepEqual(stages, ["Jester delegates", ...toolStages, "foreground integrates", "direct"]);
  console.log(`Pi Node CLI (${provider}/${model}, loopback only): ${stages.join(" → ")}`);
  if (!hasRg) console.log("Alfred grep: offline dependency error verified (rg not on PATH)");
  if (!hasFd) console.log("Alfred find: offline dependency error verified (fd/fdfind not on PATH)");
} finally {
  server.close();
  rmSync(scratch, { recursive: true, force: true });
}
