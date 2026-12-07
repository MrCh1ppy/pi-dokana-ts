import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { Check } from "typebox/value";
import { createPool } from "../worker-spike/runtime/pool.mjs";
import { hasModelStream, openHostNode } from "./host-node.mjs";
import { jester, parseDelegation, taskStatusTool, workerPolicy } from "./roles.mjs";

const REQUEST = "pi-dokana:request";
const ANCHOR = "pi-dokana:anchor";
const RESULT = "pi-dokana:result";
const terminal = new Set(["completed", "failed", "cancelled", "needs_review"]);

function owner(ctx) {
  return createHash("sha256").update(JSON.stringify([resolve(ctx.cwd), ctx.sessionManager.getSessionId()])).digest("hex");
}

export function createHost(pi) {
  let active;
  const report = (ctx, error) => ctx.ui.notify(`pi-dokana: ${String(error)}`, "error");
  const ours = (host, entry) => entry.type === "custom_message" && entry.customType === RESULT && entry.details?.owner === host.owner;
  const delivered = (host) => new Set(host.ctx.sessionManager.getEntries().filter((entry) => ours(host, entry)).map((entry) => entry.details.key));

  function branchRequests(host, entries) {
    // A request receipt can be shared with a sibling; only its latest effective anchor counts.
    const branch = new Set(entries.map(({ id }) => id));
    return [...host.requests].filter(([, { anchor }]) => branch.has(anchor));
  }

  function review(host, branch) {
    const pending = new Map();
    const requests = new Map();
    let turn, reply;
    for (const entry of branch) {
      const { message } = entry;
      if (ours(host, entry)) {
        pending.set(entry.id, entry);
        turn = entry.id;
        reply = undefined;
      } else if (entry.type === "custom_message" || message?.role === "user") {
        turn = reply = undefined; // A later prompt is not evidence that the automatic follow-up finished.
      } else if (!turn) {
        continue;
      } else if (message?.role === "assistant") {
        requests.clear();
        reply = message.stopReason === "stop" || message.stopReason === "toolUse" ? entry : undefined;
        if (message.stopReason === "stop" && message.content.some((part) => part.type === "text" && part.text.trim())) {
          pending.delete(turn);
          turn = reply = undefined;
        }
      } else if (reply && entry.type === "custom" && entry.customType === REQUEST && entry.data?.owner === host.owner) {
        requests.set(entry.data.key, entry.data);
      } else if (reply && message?.role === "toolResult" && message.toolName === "delegate" && message.isError === false) {
        const id = message.details?.id;
        // Intent alone is not enough: the same reply must have returned a complete acceptance receipt.
        if (typeof id === "string" && id.trim() && message.content?.some((part) =>
          part.type === "text" && part.text === `Task accepted: ${id}`) && reply.message.content.some((part) => {
          const request = requests.get(`${reply.id}:${part.id}`);
          return part.type === "toolCall" && part.name === "delegate" && part.id === message.toolCallId &&
            typeof part.arguments?.task === "string" && request?.task === part.arguments.task.trim() &&
            (part.arguments.role === undefined || request.role === part.arguments.role);
        })) {
          pending.delete(turn);
          turn = reply = undefined;
        }
      }
    }
    const { ctx, treeResult } = host;
    host.treeResult = undefined;
    // Pi navigates to a selected custom message's parent, putting its text in the editor.
    const detached = treeResult && treeResult.parentId === ctx.sessionManager.getLeafId() &&
      !ctx.sessionManager.getEntries().some((entry) => entry.parentId === treeResult.id);
    if (detached) pending.set(treeResult.id, treeResult);
    for (const entry of pending.values()) {
      const inEditor = detached && entry === treeResult;
      if (host.warned.has(entry.id) && !inEditor) continue;
      const id = entry.details.id;
      const source = inEditor ? "Add this instruction to the result text in the editor (or copy the saved result from /tree):" : "Ask the current model:";
      ctx.ui.notify(`pi-dokana: needs_review — no completed automatic follow-up recorded for task ${id}. ` +
        `It may already have incurred a charge; pi-dokana will not retry it automatically. ${source} ` +
        `“Integrate the saved result for task ${id} into your answer without running the task again.”`, "warning");
    }
    host.warned = new Set(pending.keys());
  }

  function schedule(host) {
    if (active !== host || host.tick) return;
    host.tick = setImmediate(() => {
      host.tick = undefined;
      if (active !== host || host.launching || !host.ctx.isIdle()) return;
      const entries = host.ctx.sessionManager.getBranch();
      review(host, entries);
      if (!hasModelStream(host.ctx)) return;
      const seen = delivered(host);
      for (const [key, { id }] of branchRequests(host, entries)) {
        if (seen.has(key)) continue;
        const row = host.pool.get(id);
        if (!terminal.has(row?.state)) continue;
        const text = row.state === "completed" ? row.result : row.error;
        // The run may not have persisted the message yet. Reserve one launch in memory;
        // only the actual result entry counts as delivery when reconciling after restart.
        host.launching = key;
        pi.sendMessage({
          customType: RESULT, display: true,
          content: `Task ${id} ${row.state}${text ? `:\n${text}` : "."}`,
          details: { owner: host.owner, key, id, state: row.state },
        }, { triggerTurn: true });
        break; // The next terminal result gets its own idle turn.
      }
    });
  }

  function wake(ctx) {
    const host = active;
    if (!host || host.owner !== owner(ctx)) return;
    host.ctx = ctx;
    if (hasModelStream(ctx)) void Promise.resolve(host.pool.start()).catch((error) => report(ctx, error));
    schedule(host);
  }

  async function close() {
    const host = active;
    active = undefined;
    if (!host) return;
    clearImmediate(host.tick);
    await host.pool.close();
  }

  return {
    async open(ctx) {
      await close();
      const scope = owner(ctx);
      const stateDir = resolve(ctx.cwd, process.env.PI_DOKANA_STATE_DIR || ".pi-dokana", scope);
      mkdirSync(stateDir, { recursive: true, mode: 0o700 });
      const host = { owner: scope, ctx, requests: new Map(), warned: new Set(), tick: undefined };
      host.pool = createPool({ stateDir, cwd: ctx.cwd,
        openNode: (options) => openHostNode({ ...options, stateDir }, host.ctx),
        onChange: () => schedule(host),
      });
      active = host;
      try {
        const seen = delivered(host);
        for (const entry of ctx.sessionManager.getEntries()) {
          if (entry.type !== "custom" || entry.data?.owner !== scope) continue;
          if (entry.customType === REQUEST) {
            const { key, task, role: savedRole } = entry.data;
            // A pre-role intent may be replayed, but never with the new role's tools.
            const role = workerPolicy(savedRole).id;
            if (seen.has(key)) {
              const row = host.pool.byKey(key);
              if (row?.task === task && row.role === role) host.requests.set(key, { id: row.id, anchor: entry.id });
            } else {
              const { id } = host.pool.submit({ key, task, role });
              host.requests.set(key, { id, anchor: entry.id });
            }
          } else if (entry.customType === ANCHOR) {
            for (const key of entry.data.keys) {
              const request = host.requests.get(key);
              if (request) request.anchor = entry.data.anchor;
            }
          }
        }
        wake(ctx);
      } catch (error) {
        await close();
        throw error;
      }
    },
    close,
    wake,
    beforeTree(ctx, targetId) {
      const host = active;
      if (!host || host.owner !== owner(ctx)) return;
      // Pi can defer a trigger inside another async agent_settled handler even
      // though isIdle() is true. Do not let the branch move before that run starts.
      if (host.launching) return { cancel: true };
      host.treeTarget = targetId;
    },
    tree(ctx) {
      const host = active;
      if (!host || host.owner !== owner(ctx)) return;
      const target = host.treeTarget && ctx.sessionManager.getEntry(host.treeTarget);
      host.treeTarget = undefined;
      host.treeResult = target && ours(host, target) ? target : undefined;
      wake(ctx);
    },
    started(event, ctx) {
      const host = active;
      const message = event.messageType === "custom" ? event.message : undefined;
      if (host?.launching && message?.customType === RESULT && message.details?.key === host.launching &&
        host.owner === owner(ctx)) host.launching = undefined; // Pi now marks the run streaming.
    },
    settled(ctx) {
      const host = active;
      if (!host || host.owner !== owner(ctx)) return;
      const branch = ctx.sessionManager.getBranch();
      const anchor = branch.findLast((entry) => entry.type !== "custom")?.id;
      const seen = delivered(host);
      const keys = branchRequests(host, branch).filter(([key, request]) => !seen.has(key) &&
        request.anchor !== anchor).map(([key]) => key);
      if (anchor && keys.length) {
        // Freeze the latest head of the owning branch, not just the shared receipt.
        pi.appendEntry(ANCHOR, { owner: host.owner, anchor, keys });
        for (const key of keys) host.requests.get(key).anchor = anchor;
      }
      wake(ctx);
    },
    submit(ctx, callId, input) {
      const { task, role } = parseDelegation(jester, input);
      const host = active;
      if (!host || host.owner !== owner(ctx)) throw new Error("No pool for this foreground session");
      if (!hasModelStream(ctx)) throw new Error("Delegation requires a selected provider model with a model registry stream");
      const manager = ctx.sessionManager;
      if (!manager.getSessionFile()) throw new Error("Delegation requires a saved session (omit --no-session)");
      // A provider can reuse call IDs across turns; dedup by the persisted assistant call.
      const call = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant" &&
        entry.message.content.some((part) => part.type === "toolCall" && part.name === "delegate" && part.id === callId));
      if (!call) throw new Error("Cannot locate the persisted delegate call");
      const key = `${call.id}:${callId}`;
      if (host.requests.has(key)) return host.pool.submit({ key, task, role }).id;
      // Write intent before enqueueing. Startup replays with the same pool key if interrupted.
      pi.appendEntry(REQUEST, { owner: host.owner, key, task, role });
      const anchor = manager.getLeafId();
      const { id } = host.pool.submit({ key, task, role });
      host.requests.set(key, { id, anchor });
      wake(ctx);
      return id;
    },
    status(ctx, input) {
      const host = active;
      if (!host || host.owner !== owner(ctx)) throw new Error("No status access for this foreground session");
      if (!Check(taskStatusTool.parameters, input)) throw new TypeError("Invalid task_status input");
      const { runId, taskId, tree } = input;
      const branch = host.ctx.sessionManager.getBranch();
      const rootIds = branchRequests(host, branch).map(([, { id }]) => id);
      const rows = host.pool.status({ rootIds, runId, tree });
      if (runId !== undefined && !rows.length) throw new Error("Unknown or unauthorized runId");
      return taskId === undefined ? rows : rows.filter((row) => row.taskId === taskId);
    },
  };
}
