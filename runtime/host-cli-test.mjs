import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

assert.ok(process.argv[2], 'Usage: node runtime/host-cli-test.mjs "$(command -v pi)" [--shallow]');
const pi = resolve(process.argv[2]);
const repo = fileURLToPath(new URL("../", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "dokana-cli-"));
const extension = join(scratch, "standalone-extension");
const entry = join(extension, "index.ts");
const probe = join(scratch, "probe.ts");
const provider = "kimi-coding", model = "k3-256k-dokana-test";
const shallow = process.argv[3] === "--shallow";
const rootResult = shallow ? "root loopback result" : "root incorporated: child incorporated: grandchild leaf result";
const stages = [], serverErrors = [];
const textOf = ({ content } = {}) => typeof content === "string" ? content : (content ?? []).map(({ text }) => text).join("");
const hostTools = ["bash", "delegate", "edit", "read", "task_status", "write"];
const workerTools = ["bash", "delegate", "edit", "find", "grep", "ls", "read", "task_status", "write"];

function responseFor({ messages, tools, model: modelId }) {
  assert.equal(modelId, model);
  const user = messages.findLast(({ role }) => role === "user");
  const text = textOf(user);
  const foreground = !text.startsWith("{");
  assert.deepEqual(tools.map((tool) => tool.function.name).sort(), foreground ? hostTools : workerTools);
  assert.match(textOf(messages.find(({ role }) => role === "system")), foreground ? /You are Jester/ : /You are Alfred/);
  const call = (name, args) => ({ tool_calls: [{ index: 0, id: `call_${stages.length}`, type: "function", function: {
    name, arguments: JSON.stringify(args),
  } }] });
  if (text === "answer directly") { stages.push("direct"); return { content: "loopback direct answer" }; }
  if (text === "call delegate now") { stages.push("foreground delegate"); return call("delegate", { task: "root input", role: "alfred" }); }
  if (text.startsWith("Task ")) {
    stages.push("foreground integrates");
    assert.ok(text.endsWith(`completed:\n${rootResult}`), text);
    assert.ok(messages.some(({ role, content }) => role === "tool" && JSON.stringify(content).includes("Task accepted:")));
    return { content: `foreground incorporated: ${rootResult}` };
  }
  assert.doesNotMatch(JSON.stringify(messages), /call delegate now|answer directly/);
  const input = JSON.parse(text);
  if (input.task === "root input" && !stages.includes("root")) {
    assert.equal(input.parentId, null);
    stages.push("root");
    return shallow ? { content: rootResult } : call("delegate", { task: "child input" });
  }
  if (input.task === "child input" && !stages.includes("child")) {
    assert.equal(typeof input.parentId, "string");
    stages.push("child");
    return call("delegate", { task: "grandchild input", role: "alfred" });
  }
  if (input.task === "grandchild input") {
    const read = messages.findLast(({ role }) => role === "tool");
    if (!read) return call("read", { path: "fixture.txt" });
    assert.match(textOf(read), /dokana scratch fixture/);
    stages.push("grandchild");
    return { content: "grandchild leaf result" };
  }
  assert.ok(input.result, `Expected worker.event on resume, got ${text}`);
  const task = messages.find((message) => message.role === "user" && textOf(message).includes('"task"'));
  const initial = JSON.parse(textOf(task));
  assert.equal(input.parentId, initial.jobId);
  const isChild = initial.task === "child input";
  assert.equal(input.result, isChild ? "grandchild leaf result" : "child incorporated: grandchild leaf result");
  stages.push(isChild ? "child integrates" : "root integrates");
  return { content: `${isChild ? "child" : "root"} incorporated: ${input.result}` };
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

async function rpc(name, args, action) {
  const cwd = join(scratch, name);
  const agent = join(cwd, "agent");
  const state = join(cwd, "state");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(cwd, "fixture.txt"), "dokana scratch fixture\n");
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
    assert.equal(readdirSync(state).length, 1);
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
    pi.registerCommand("dokana-probe", { handler: () => {
      pi.appendEntry("dokana-probe:tools", { tools: pi.getActiveTools(), node: process.versions.node, bun: process.versions.bun });
    } });
  }`);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const checkTools = async ({ response, wait }) => {
    await response("tools", "prompt", { message: "/dokana-probe" });
    const event = await wait((event) => event.entry?.customType === "dokana-probe:tools", "registered tools");
    assert.deepEqual(event.entry.data.tools.sort(), hostTools);
    assert.ok(event.entry.data.node && !event.entry.data.bun, JSON.stringify(event.entry.data));
  };
  await rpc("no-model", [], async (rpc) => {
    const { model } = await rpc.response("state", "get_state");
    assert.ok(!model || model.api === "unknown", JSON.stringify(model));
    await checkTools(rpc);
  });
  await rpc("loopback", ["--model", `${provider}/${model}`], async (rpc) => {
    const { model: selected } = await rpc.response("state", "get_state");
    assert.equal(`${selected.provider}/${selected.id}`, `${provider}/${model}`);
    assert.equal(selected.baseUrl, `http://127.0.0.1:${server.address().port}/v1`);
    await checkTools(rpc);
    await rpc.response("direct", "prompt", { message: "answer directly" });
    await rpc.wait((event) => event.type === "agent_settled", "direct turn settled");
    await rpc.wait((event) => event.type === "message_end" && JSON.stringify(event.message).includes("loopback direct answer"), "direct answer");
    await rpc.response("delegate", "prompt", { message: "call delegate now" });
    const receipt = await rpc.wait((event) => event.type === "tool_execution_end" && event.toolName === "delegate" && !event.isError, "delegate receipt");
    assert.equal(receipt.result.terminate, true);
    assert.match(receipt.result.content[0].text, /^Task accepted: /);
    const result = await rpc.wait((event) => event.type === "message_end" && event.message?.customType === "pi-dokana:result", "pool result");
    assert.deepEqual(serverErrors, []);
    assert.equal(result.message.details.id, receipt.result.details.id);
    assert.ok(result.message.content.endsWith(rootResult));
    await rpc.wait((event) => event.type === "message_end" && event.message?.role === "assistant" &&
      JSON.stringify(event.message.content).includes(`foreground incorporated: ${rootResult}`), "foreground integration turn");
  });
  assert.deepEqual(stages, ["direct", "foreground delegate", "root",
    ...(shallow ? [] : ["child", "grandchild", "child integrates", "root integrates"]), "foreground integrates"]);
  console.log(`Pi Node CLI (${provider}/${model}, loopback only): ${stages.join(" → ")}`);
} finally {
  server.close();
  rmSync(scratch, { recursive: true, force: true });
}
