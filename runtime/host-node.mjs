import { lstatSync, mkdirSync } from "node:fs";
import { dirname, extname, join } from "node:path";
import { createAgentSession, createExtensionRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export const delegateTool = {
  name: "delegate", label: "Delegate",
  parameters: Type.Object({ task: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
};

export function requireTask(task) {
  if (typeof task !== "string" || !task.trim()) throw new Error("delegate requires a non-empty task");
  return task.trim();
}

const streamMethod = (registry) => typeof registry?.streamSimple === "function" ? registry.streamSimple : registry?.stream;
export const hasModelStream = (ctx) => !!ctx?.model && !["unknown", "pi-virtual"].includes(ctx.model.api) &&
  typeof streamMethod(ctx.modelRegistry) === "function";

export async function openHostNode({ cwd, stateDir, sessionFile, onEvent }, ctx) {
  if (!hasModelStream(ctx)) throw new Error("No foreground model stream available");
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
    getSystemPrompt: () => "Complete the assigned task. Answer directly or delegate one self-contained child task at a time, then use the returned child result to continue.",
    getSystemPromptSource: () => undefined,
    getAppendSystemPrompt: () => [],
    getAppendSystemPromptSources: () => [],
    extendResources: () => {},
    reload: async () => {},
  };
  const { session } = await createAgentSession({
    cwd, agentDir: stateDir, sessionManager, resourceLoader, modelRuntime, model, thinkingLevel: "off",
    settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off" }),
    tools: ["delegate"],
    customTools: [{
      ...delegateTool,
      description: "Queue one child task. Continue when the pool returns its result.",
      async execute(callId, { task }) {
        const receipt = await onEvent("delegate", { key: callId, task: requireTask(task) });
        return { content: [{ type: "text", text: JSON.stringify(receipt) }], details: receipt, terminate: true };
      },
    }],
  });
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
