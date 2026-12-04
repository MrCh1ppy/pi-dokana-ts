import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHost } from "./runtime/host.mjs";
import { delegateTool, hasModelStream } from "./runtime/host-node.mjs";

export default function (pi: ExtensionAPI) {
  const host = createHost(pi);

  pi.on("session_start", (_event, ctx) => host.open(ctx));
  pi.on("session_shutdown", () => host.close());
  pi.on("session_before_tree", ({ preparation }, ctx) => host.beforeTree(ctx, preparation.targetId));
  pi.on("session_tree", (_event, ctx) => host.tree(ctx));
  pi.on("session_compact", (_event, ctx) => host.wake(ctx));
  pi.on("session_compact_failed", (_event, ctx) => host.wake(ctx));
  pi.on("model_select", (_event, ctx) => host.wake(ctx));
  pi.on("agent_settled", (_event, ctx) => host.settled(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    host.started(event, ctx);
    return {
      systemPrompt: `${event.systemPrompt}\n\nAnswer directly when you can. For a separate task that can run in the background, call delegate with a self-contained task and stop after the receipt. When the task result arrives, use it to answer the original request; do not delegate again just to fetch the result.`,
    };
  });

  pi.registerTool({
    ...delegateTool,
    description: "Start a separate task in the background and return its receipt immediately.",
    async execute(callId, { task }, _signal, _update, ctx: ExtensionContext) {
      if (!hasModelStream(ctx)) throw new Error("Delegation requires a selected provider model with a model registry stream");
      const id = host.submit(ctx, callId, task);
      // The tool result is the acknowledgement; the result event starts a new turn.
      return { content: [{ type: "text", text: `Task accepted: ${id}` }], details: { id }, terminate: true };
    },
  });
}
