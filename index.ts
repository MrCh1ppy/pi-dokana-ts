import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHost } from "./runtime/host.mjs";
import { delegateTool, jester, taskStatusTool } from "./runtime/roles.mjs";

export default function (pi: ExtensionAPI) {
  const host = createHost(pi);

  pi.on("session_start", async (_event, ctx) => {
    pi.setActiveTools(jester.tools);
    const { loadConfig, resolveRole } = await import("./runtime/config.mjs");
    const agents = loadConfig(ctx.cwd);
    if (agents.jester) {
      const { model, thinkingLevel } = resolveRole(agents, "jester", ctx);
      if (agents.jester.model && !await pi.setModel(model)) {
        throw new Error(`${agents.jester.modelPath}: agents.jester.model: Pi could not select ${agents.jester.model}`);
      }
      pi.setThinkingLevel(thinkingLevel);
    }
    return host.open(ctx);
  });
  pi.on("session_shutdown", () => host.close());
  pi.on("session_before_tree", ({ preparation }, ctx) => host.beforeTree(ctx, preparation.targetId));
  pi.on("session_tree", (_event, ctx) => {
    // Pi restores the selected branch's historical tool loadout before this event.
    pi.setActiveTools(jester.tools);
    host.tree(ctx);
  });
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

  pi.registerTool({
    ...delegateTool,
    description: `Assign a background task and return its run ID immediately. Allowed roles: ${jester.allowedTargets.join(", ")}.`,
    execute(callId, input, _signal, _update, ctx: ExtensionContext) {
      const id = host.submit(ctx, callId, input);
      return { content: [{ type: "text", text: `Task accepted: ${id}` }], details: { id }, terminate: true };
    },
  });

  pi.registerTool({
    ...taskStatusTool,
    execute(_callId, input, _signal, _update, ctx: ExtensionContext) {
      return { content: [{ type: "text", text: JSON.stringify(host.status(ctx, input)) }] };
    },
  });
}
