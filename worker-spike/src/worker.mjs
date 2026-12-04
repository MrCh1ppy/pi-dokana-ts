import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const sdkRoot = process.env.PI_CODING_AGENT_PATH;
const sdk = await import(sdkRoot
  ? pathToFileURL(join(sdkRoot, "dist/index.js")).href
  : "@earendil-works/pi-coding-agent");
const { createAgentSession, createExtensionRuntime, ModelRuntime, SessionManager,
  SettingsManager, VERSION } = sdk;

export const piVersion = VERSION;
const emptyResources = (systemPrompt) => ({
  getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
  getSkills: () => ({ skills: [], diagnostics: [] }),
  getPrompts: () => ({ prompts: [], diagnostics: [] }),
  getThemes: () => ({ themes: [], diagnostics: [] }),
  getAgentsFiles: () => ({ agentsFiles: [] }),
  getSystemPrompt: () => systemPrompt,
  getSystemPromptSource: () => undefined,
  getAppendSystemPrompt: () => [],
  getAppendSystemPromptSources: () => [],
  extendResources: () => {},
  reload: async () => {},
});
const settings = () => SettingsManager.inMemory({
  compaction: { enabled: false }, retry: { enabled: false }, cacheWarming: "off",
});

/** A controlled provider is local test input; all orchestration below uses the real Pi SDK. */
export async function openWorker({ cwd, sessionDir, agentDir, stream, sessionFile,
  model, modelRuntime, onEvent = () => {}, customTools = [], toolNames }) {
  let runtime = modelRuntime;
  let selectedModel = model;
  if (!runtime || !selectedModel) {
    if (runtime || selectedModel || !stream) {
      throw new Error("Use controlled stream alone, or supply both model and modelRuntime");
    }
    runtime = await ModelRuntime.create({
      authPath: join(agentDir, "auth.json"), modelsPath: null,
      allowModelNetwork: false, refreshOnCreate: false,
    });
    const provider = `worker-controlled-${randomUUID()}`;
    runtime.registerProvider(provider, {
      name: "Local controlled provider", baseUrl: "http://127.0.0.1:0",
      apiKey: "controlled-local-no-credential", api: "openai-completions", streamSimple: stream,
      models: [{ id: "controlled", input: ["text"], cost: { input: 0, output: 0,
        cacheRead: 0, cacheWrite: 0 }, reasoning: false, contextWindow: 100000, maxTokens: 4096 }],
    });
    selectedModel = runtime.getModel(provider, "controlled");
  }
  const manager = sessionFile ? SessionManager.open(sessionFile, sessionDir, cwd) :
    SessionManager.create(cwd, sessionDir);
  const managerFile = manager.getSessionFile();
  if (sessionFile && managerFile !== sessionFile) {
    throw new Error(`Exact reopen failed: expected ${sessionFile}, got ${managerFile}`);
  }
  const restored = manager.buildSessionContext().messages.map((message) => structuredClone(message));
  const delegate = {
    name: "delegate", label: "Delegate",
    description: "Queue a child task and wait for its result in a subsequent turn.",
    parameters: { type: "object", properties: { task: { type: "string" } },
      required: ["task"], additionalProperties: false },
    execute: async (_id, { task }) => {
      const accepted = onEvent("delegate", { task });
      return { content: [{ type: "text", text: JSON.stringify(accepted) }],
        details: accepted, terminate: true };
    },
  };
  const { session } = await createAgentSession({
    cwd, agentDir, model: selectedModel, modelRuntime: runtime, thinkingLevel: "off",
    settingsManager: settings(), sessionManager: manager,
    resourceLoader: emptyResources("Complete the task. Delegate one child task at a time when needed. Use child results to continue."),
    tools: toolNames ?? ["delegate"],
    customTools: [delegate, ...customTools],
  });
  session.subscribe((event) => {
    if (["agent_start", "agent_end", "agent_settled", "tool_execution_start",
      "tool_execution_end", "message_end"].includes(event.type)) onEvent("sdk", event);
  });
  return { session, restored };
}

/** Real-model seam: no auth probe or network access is done by this spike. */
export async function createRealModelRuntime(agentDir) {
  return await ModelRuntime.create({ authPath: join(agentDir, "auth.json"),
    modelsPath: join(agentDir, "models.json"), allowModelNetwork: false, refreshOnCreate: false });
}

export function messageText(message) {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  return (message.content ?? []).filter((part) => part.type === "text")
    .map((part) => part.text).join("");
}

/** FIFO execution slices. Parentage is bound by the calling session's tool. */
export function createWorkerPool(options) {
  const { cwd, sessionDir, agentDir, stream, model, modelRuntime,
    onProgress = () => {} } = options;
  if (options.maxActive !== undefined && options.maxActive !== 1) {
    throw new Error("This spike only supports maxActive=1");
  }
  const jobs = new Map();
  const queue = [];
  const events = [];
  const sessions = new Set();
  let active = null;
  let draining;
  let counter = 0;
  const record = (kind, data = {}) => {
    const event = { seq: events.length + 1, kind, active: active ? 1 : 0,
      at: new Date().toISOString(), ...data };
    events.push(event);
    onProgress(event);
    return event;
  };
  const create = (task, parentId) => {
    if (typeof task !== "string" || !task.trim()) throw new Error("task is required");
    const id = `job-${++counter}`;
    const job = { id, parentId, task, children: [],
      input: { customType: "worker.task", details: { jobId: id, parentId, task } } };
    jobs.set(id, job);
    if (parentId !== null) jobs.get(parentId).children.push(id);
    record("created", { job: id, parentId });
    return job;
  };
  const enqueue = (job, state = "queued") => {
    job.state = state;
    queue.push(job);
    record("queued", { job: job.id });
    draining ??= Promise.resolve().then(pump);
    return { accepted: true, jobId: job.id, state, active: active ? 1 : 0 };
  };
  const dispatch = (spec) => {
    if (!spec || Object.keys(spec).some(key => key !== "task")) throw new Error("Root dispatch accepts only task");
    const job = create(spec.task, null);
    job.completion = Promise.withResolvers();
    job.completion.promise.catch(() => {});
    return enqueue(job);
  };
  const close = async (session) => {
    await session.waitForIdle();
    session.dispose();
    sessions.delete(session);
  };
  const run = async (job) => {
    const { session, restored } = await openWorker({
      cwd, sessionDir, agentDir, stream, model, modelRuntime,
      sessionFile: job.sessionFile,
      onEvent: (kind, event) => {
        if (kind === "delegate") {
          if (active !== job || job.pending) throw new Error("Only one pending child per turn");
          const child = create(event.task, job.id);
          job.pending = child.id;
          return enqueue(child);
        }
        record(kind, { job: job.id, event });
      },
    });
    sessions.add(session);
    job.sessionFile ??= session.sessionFile;
    record("session_opened", { job: job.id, sessionFile: job.sessionFile,
      resumed: restored.length > 0, restored, tools: session.getActiveToolNames() });
    try {
      const input = job.input;
      if (input.customType === "worker.event") record("consuming_child_event", {
        job: job.id, childId: input.details.jobId });
      await session.sendCustomMessage({ ...input, content: JSON.stringify(input.details), display: true }, { triggerTurn: true });
      record("settled", { job: job.id });
      const last = session.messages.at(-1);
      if (["error", "aborted"].includes(last?.stopReason)) throw new Error(last.errorMessage ?? last.stopReason);
      if (job.pending) {
        job.state = "waiting_child";
        record("waiting_child", { job: job.id, childId: job.pending });
        return;
      }
      if (last?.role !== "assistant") throw new Error("Expected final assistant message");
      job.result = messageText(last);
      job.state = "completed";
      record("completed", { job: job.id, result: job.result });
    } finally {
      await close(session);
      record("session_disposed", { job: job.id, sessionFile: job.sessionFile });
    }
  };
  async function pump() {
    try {
      while (queue.length) {
        const job = queue.shift();
        active = job;
        record("started", { job: job.id, resumed: job.state === "resuming" });
        try {
          try { await run(job); } finally {
            active = null;
            record("released", { job: job.id });
          }
          if (job.state !== "completed") continue;
          const final = { event: "completed", jobId: job.id, parentId: job.parentId, result: job.result };
          if (job.parentId !== null) {
            const parent = jobs.get(job.parentId);
            if (parent.state !== "waiting_child" || parent.pending !== job.id) throw new Error("Unexpected child result");
            parent.pending = null;
            parent.input = { customType: "worker.event", details: final };
            enqueue(parent, "resuming");
          } else job.completion.resolve({ ...final, children: [...job.children], sessionFile: job.sessionFile });
          record("delivered", { job: job.id, parentId: job.parentId, result: job.result });
        } catch (error) {
          if (job.pending) {
            const index = queue.findIndex(child => child.id === job.pending);
            if (index >= 0) queue.splice(index, 1)[0].state = "cancelled";
          }
          for (let node = job; node; node = jobs.get(node.parentId)) {
            node.state = "failed";
            record("failed", { job: node.id, error: String(error) });
            node.completion?.reject(error);
          }
        }
      }
    } finally { draining = undefined; }
  }
  return {
    dispatch,
    done: (id) => jobs.get(id)?.completion?.promise ?? Promise.reject(new Error(`Unknown root ${id}`)),
    getJob: (id) => {
      const job = jobs.get(id);
      if (!job) return;
      const { id: jobId, parentId, task, state, sessionFile, children, result } = job;
      return { id: jobId, parentId, task, state, sessionFile, children: [...children], result };
    },
    events,
    get activeCount() { return active ? 1 : 0; },
    get liveSessions() { return sessions.size; },
    dispose: async () => { await draining; },
  };
}

export async function runDelegation({ task, ...options }) {
  const pool = createWorkerPool(options);
  try {
    const { jobId } = pool.dispatch({ task });
    const final = await pool.done(jobId);
    return { final, events: pool.events, job: pool.getJob(jobId) };
  } finally { await pool.dispose(); }
}
