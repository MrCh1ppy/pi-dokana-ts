import { lstatSync, mkdirSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { createAgentSession, createExtensionRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { parseDelegation, taskStatusTool, workerPolicy } from "./roles.mjs";

export const delegateTool = {
  name: "delegate", label: "Delegate",
  parameters: Type.Object({
    task: Type.String({ minLength: 1 }),
    title: Type.String({ minLength: 1, maxLength: 60, description: "Short, human-readable title for task status (1–60 characters; omit surrounding whitespace)." }),
    role: Type.Optional(Type.String({ description: "Target role ID; omit if only one is allowed" })),
  }, { additionalProperties: false }),
};

export function delegateKey(manager, callId) {
  // A provider can reuse call IDs across turns; dedup by the persisted assistant call.
  const call = manager.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant" &&
    entry.message.content.some((part) => part.type === "toolCall" && part.name === "delegate" && part.id === callId));
  if (!call) throw new Error("Cannot locate the persisted delegate call");
  return `${call.id}:${callId}`;
}

const streamMethod = (registry) => typeof registry?.streamSimple === "function" ? registry.streamSimple : registry?.stream;
export const hasModelStream = (ctx) => !!ctx?.model && !["unknown", "pi-virtual"].includes(ctx.model.api) &&
  typeof streamMethod(ctx.modelRegistry) === "function";

export async function openHostNode({ cwd, stateDir, sessionFile, onEvent, role }, ctx) {
  if (!hasModelStream(ctx)) throw new Error("No foreground model stream available");
  const policy = workerPolicy(role);
  const { model, modelRegistry } = ctx;
  const stream = streamMethod(modelRegistry).bind(modelRegistry);
  const sessions = join(stateDir, "nodes");
  mkdirSync(sessions, { recursive: true, mode: 0o700 });
  if (sessionFile && (dirname(sessionFile) !== sessions || extname(sessionFile) !== ".jsonl" ||
    !lstatSync(sessionFile, { throwIfNoEntry: false })?.isFile())) {
    throw new Error("Worker transcript is missing or outside the node session directory");
  }
  const sessionManager = sessionFile ? SessionManager.open(sessionFile, sessions, cwd) : SessionManager.create(cwd, sessions);
  const restored = sessionManager.buildSessionContext().messages;
  const sameModel = (provider, id) => provider === model.provider && id === model.id ? model : undefined;
  // The SDK installs this as its stream function. No ModelRuntime/AuthStorage is created;
  // provider configuration and request-time authentication stay behind the host registry.
  const modelRuntime = { getModel: sameModel, getPhysicalModel: sameModel, streamSimple: stream };
  const extensions = { extensions: [], errors: [], runtime: createExtensionRuntime() };
  const empty = { diagnostics: [] };
  const resourceLoader = {
    getExtensions: () => extensions,
    getSkills: () => ({ ...empty, skills: [] }),
    getPrompts: () => ({ ...empty, prompts: [] }),
    getThemes: () => ({ ...empty, themes: [] }),
    getAgentsFiles: () => ({ agentsFiles: [] }),
    getSystemPrompt: () => policy.prompt,
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  const { session } = await createAgentSession({
    cwd, agentDir: stateDir, sessionManager, resourceLoader, modelRuntime, model, thinkingLevel: "off",
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }),
    tools: [...policy.tools],
    customTools: [{
      ...delegateTool,
      description: "Queue one child task. Continue when the pool returns its result." +
        (policy.allowedTargets.length ? ` Allowed roles: ${policy.allowedTargets.join(", ")}.` : ""),
      async execute(callId, input) {
        const assignment = parseDelegation(policy, input);
        const receipt = await onEvent("delegate", { key: delegateKey(sessionManager, callId), ...assignment });
        return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: receipt, terminate: true };
      }
    }, {
        ...taskStatusTool,
        async execute(_callId, input) {
          const result = await onEvent("task_status", input);
          return { content: [{ type: "text", text: JSON.stringify(result) }] };
        },
    }].filter((tool) => policy.tools.includes(tool.name)),
  });
  // Replay restores history, not authority over the current tool loadout.
  session.setActiveToolsByName(policy.tools);
  return { restored, session: {
    sessionFile: session.sessionFile,
    get messages() { return session.messages; },
    async sendCustomMessage(message, options) {
      await session.sendCustomMessage(message, options);
      const response = session.messages.at(-1);
      if (["error", "aborted"].includes(response?.stopReason) || response?.isError) {
        throw new Error(response?.errorMessage ?? "Worker turn failed");
      }
    },
    waitForIdle: () => session.waitForIdle(),
    dispose: () => session.dispose(),
  } };
}
