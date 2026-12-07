import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createHost } from "./runtime/host.mjs";
import { jester } from "./runtime/roles.mjs";

export default function (pi: ExtensionAPI) {
  const host = createHost(pi);

  pi.on("session_start", (_event, ctx) => {
    pi.setActiveTools(jester.tools);
    return host.open(ctx);
  });
  pi.on("session_shutdown", () => host.close());
  pi.on("session_before_tree", ({ preparation }, ctx) => host.beforeTree(ctx, preparation.targetId));
  pi.on("session_tree", (_event, ctx) => host.tree(ctx));
  pi.on("session_compact", (_event, ctx) => host.wake(ctx));
  pi.on("session_compact_failed", (_event, ctx) => host.wake(ctx));
  pi.on("model_select", (_event, ctx) => host.wake(ctx));
  pi.on("agent_settled", (_event, ctx) => host.settled(ctx));
  pi.on("before_agent_start", (event, ctx) => {
    pi.setActiveTools(jester.tools);
    event.systemPromptOptions.selectedTools = jester.tools;
    host.started(event, ctx);
    return {
      systemPrompt: `${event.systemPrompt}\n\n${jester.prompt}`,
    };
  });

  pi.registerCommand("alfred", {
    description: "Submit a background task to Alfred: /alfred <task>",
    handler(args, ctx) {
      try {
        ctx.ui.notify(`Task accepted: ${host.submitAlfred(ctx, args)}`, "info");
      } catch (error) {
        ctx.ui.notify(`pi-dokana: ${error instanceof Error ? error.message : String(error)}`, "error");
      }
    },
  });
}
