import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHost } from "./runtime/host.mjs";
import { delegateTool, hasModelStream, taskStatusTool } from "./runtime/host-node.mjs";
import { jester } from "./runtime/roles.mjs";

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
      systemPrompt: `${event.systemPrompt}\n\n${jester.prompt}`,
    };
  });

  if (jester.tools.includes(delegateTool.name)) pi.registerTool({
    ...delegateTool,
    description: `Assign a background task and return its receipt immediately. Allowed roles: ${jester.allowlist.join(", ")}.`,
    async execute(callId, input, _signal, _update, ctx: ExtensionContext) {
      if (!hasModelStream(ctx)) throw new Error("Delegation requires a selected provider model with a model registry stream");
      const id = host.submit(ctx, callId, input);
      // The tool result is the acknowledgement; the result event starts a new turn.
      return { content: [{ type: "text", text: `Task accepted: ${id}` }], details: { id }, terminate: true };
    },
  });
  if (jester.tools.includes(taskStatusTool.name)) pi.registerTool({ ...taskStatusTool, description: "Read task and authorized descendant status without waking or changing workers.",
    execute(_callId, input, _signal, _update, ctx: ExtensionContext) {
      return { content: [{ type: "text", text: JSON.stringify(host.status(ctx, input)) }] };
    },
  });
}
