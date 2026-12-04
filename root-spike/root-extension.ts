import { randomUUID } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

type Handle = { sessionId: string; jobId: string };
type Job = { handle: Handle; anchor?: string; result?: string };

export default function (pi: ExtensionAPI) {
  // ponytail: In-memory only; persist the job ledger if completions must survive reloads.
  const jobs = new Map<string, Job>();
  let ctx: ExtensionContext | undefined;
  let scheduled: ReturnType<typeof setImmediate> | undefined;

  const ownsBranch = (job: Job, leaf?: string) => job.anchor !== undefined &&
    ctx?.sessionManager.getBranch(leaf).some((entry) => entry.id === job.anchor);
  const pendingHere = () => [...jobs.values()].find((job) => job.result !== undefined && ownsBranch(job));

  function flushWhenIdle() {
    if (scheduled || !pendingHere()) return;
    // Pi defers triggerTurn inside agent_settled. Recheck the live branch outside that event.
    scheduled = setImmediate(() => {
      scheduled = undefined;
      const job = pendingHere();
      if (!job || !ctx?.isIdle()) return;
      jobs.delete(job.handle.jobId);
      pi.sendMessage({
        customType: "root-spike:result", content: `Task result: ${job.result}`,
        display: true, details: job.handle,
      }, { triggerTurn: true });
    });
  }

  pi.on("session_start", (_event, context) => { ctx = context; });
  pi.on("session_shutdown", () => {
    if (scheduled) clearImmediate(scheduled);
    scheduled = undefined;
    ctx = undefined;
    jobs.clear();
  });
  pi.on("agent_settled", () => {
    if (!ctx) return;
    const branch = ctx.sessionManager.getBranch();
    for (const job of jobs.values()) {
      if (job.anchor === undefined && branch.some((entry) => entry.type === "message" &&
        entry.message.role === "toolResult" && !entry.message.isError &&
        entry.message.toolName === "spike_submit" && entry.message.details?.jobId === job.handle.jobId)) {
        job.anchor = branch.at(-1)!.id;
      }
    }
    flushWhenIdle();
  });
  pi.on("session_tree", ({ oldLeafId }) => {
    // Freeze the departing head, not just the receipt: a later fork may share the receipt.
    if (oldLeafId) {
      for (const job of jobs.values()) if (ownsBranch(job, oldLeafId)) job.anchor = oldLeafId;
    }
    flushWhenIdle();
  });

  function findJob(payload: unknown) {
    if (!payload || typeof payload !== "object") return;
    const { sessionId, jobId } = payload as Partial<Handle>;
    const job = typeof jobId === "string" ? jobs.get(jobId) : undefined;
    if (job?.handle.sessionId === sessionId) return job;
  }

  pi.events.on("root-spike:progress-update", (payload: unknown) => {
    const job = findJob(payload);
    if (!job || job.result !== undefined || !ownsBranch(job)) return;
    const { text } = payload as { text?: unknown };
    if (typeof text === "string") pi.appendEntry("root-spike:progress", { ...job.handle, text });
  });
  pi.events.on("root-spike:finished", (payload: unknown) => {
    const job = findJob(payload);
    if (!job || job.result !== undefined) return;
    const { text } = payload as { text?: unknown };
    if (typeof text !== "string") return;
    job.result = text;
    flushWhenIdle();
  });

  pi.registerTool({
    name: "spike_submit", label: "Submit task", description: "Submit a root task and immediately return a receipt.",
    parameters: Type.Object({ task: Type.String({ minLength: 1 }), terminate: Type.Boolean() }, { additionalProperties: false }),
    async execute(_callId, { task, terminate }, _signal, _update, context) {
      const handle = { sessionId: context.sessionManager.getSessionId(), jobId: randomUUID() };
      jobs.set(handle.jobId, { handle });
      pi.events.emit("root-spike:submit", { handle: { ...handle }, task });
      return { content: [{ type: "text", text: `Task accepted: ${handle.jobId}` }], details: handle, terminate };
    },
  });
}
