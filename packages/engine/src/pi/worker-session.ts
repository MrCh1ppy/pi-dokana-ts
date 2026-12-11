import { isAbsolute, join } from 'node:path';
import {
  AgentSessionRuntime,
  createAgentSessionFromServices,
  ModelRuntime,
  SettingsManager,
  type AgentSessionEvent,
  type AgentSessionServices,
} from '@earendil-works/pi-coding-agent';
import type { Delivery, MessageId, SessionId } from '../core/engine.js';
import { agentMessage, readDelivery } from '../core/mail.js';
import { RpcError } from '../core/rpc.js';
import type { RoleSpec } from '../core/wire.js';
import { childResourceLoader } from './child-resources.js';
import { agentTools } from './driver.js';
import type { LockedSession } from './locked-session.js';
import type { AgentEvent, AgentInput, AgentToolCall } from './worker-protocol.js';

const builtinTools = new Set(['read', 'grep', 'find', 'ls', 'bash', 'powershell', 'edit', 'write']);
const TEXT_FLUSH_MS = 20;
const TEXT_CHUNK_MAX = 16 * 1024;

interface Run {
  id: string;
  done: Promise<void>;
  started: boolean;
  settled: boolean;
  aborted: boolean;
  body: string | undefined;
  error: string | undefined;
  text: string;
  textTimer: NodeJS.Timeout | undefined;
  pending: AgentInput[];
  observations: Map<MessageId, Delivery>;
  mail: Map<MessageId, Delivery>;
}

export function validateWorkerRole(role: RoleSpec) {
  if (
    new Set(role.tools).size !== role.tools.length ||
    role.tools.some((t) => !builtinTools.has(t))
  )
    throw new RpcError('Invalid role tool allowlist', 'not-applied', 'TOOL_POLICY');
}

const problem = (reason: unknown) => (reason instanceof Error ? reason.message : String(reason));

export async function openRuntimeSession(options: {
  locked: LockedSession;
  agentDir: string;
  role: RoleSpec;
  defaultModel?: RoleSpec['model'];
  id: SessionId;
  parent?: SessionId;
  signal: AbortSignal;
  event(event: AgentEvent): void;
  tool(call: AgentToolCall): Promise<unknown>;
  fault: (error: unknown) => void;
}) {
  const { locked, role, agentDir, id, parent, signal } = options;
  validateWorkerRole(role);
  if (!isAbsolute(agentDir)) throw new Error('Agent settings directory must be absolute');
  const workspace = locked.manager.getCwd();
  // Read only trusted user defaults; no workspace settings, extensions, prompts, or MCP discovery.
  const global = SettingsManager.create(workspace, agentDir, {
    projectTrusted: false,
  }).getGlobalSettings();
  const defaultProvider = options.defaultModel?.provider ?? global.defaultProvider;
  const defaultModel = options.defaultModel?.id ?? global.defaultModel;
  const settingsManager = SettingsManager.inMemory(
    {
      ...(defaultProvider !== undefined ? { defaultProvider } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
      ...(global.defaultThinkingLevel !== undefined
        ? { defaultThinkingLevel: global.defaultThinkingLevel }
        : {}),
      steeringMode: 'all',
      cacheWarming: 'off',
    },
    { projectTrusted: false },
  );
  const modelRuntime = await ModelRuntime.create({
    authPath: join(agentDir, 'auth.json'),
    modelsPath: join(agentDir, 'models.json'),
    signal,
  });
  signal.throwIfAborted();
  const model = role.model && modelRuntime.getModel(role.model.provider, role.model.id);
  if (role.model && !model)
    throw new Error(`Unavailable configured model ${role.model.provider}/${role.model.id}`);
  let run: Run | undefined;
  let closing = false;
  function toolRun() {
    if (closing || !run?.started || run.aborted || run.settled)
      throw new Error('Inactive Agent Worker tool call');
    return run.id;
  }
  const customTools = agentTools(
    {
      async spawn(profile, message, callId) {
        const result = await options.tool({
          type: 'spawn',
          runId: toolRun(),
          callId,
          profile,
          message,
        });
        if (typeof result !== 'string' || !result.trim()) throw new Error('Invalid spawn result');
        return result as SessionId;
      },
      async send(target, content, callId) {
        await options.tool({ type: 'send', runId: toolRun(), callId, target, content });
      },
      async stop(target, callId) {
        await options.tool({ type: 'stop', runId: toolRun(), callId, target });
      },
    },
    role.capabilities,
    parent,
  );
  const tools = [...role.tools, ...customTools.map((tool) => tool.name)];
  const services: AgentSessionServices = {
    cwd: workspace,
    agentDir,
    modelRuntime,
    settingsManager,
    resourceLoader: childResourceLoader(
      `Your address is ${id}. ${parent ? `Your final answer goes to your parent ${parent}.` : 'Your final answer goes to the user.'}\n${role.prompt}`,
    ),
    diagnostics: [],
  };
  const { session, modelFallbackMessage } = await createAgentSessionFromServices({
    services,
    sessionManager: locked.manager,
    ...(model ? { model } : {}),
    ...(role.thinking !== undefined ? { thinkingLevel: role.thinking } : {}),
    tools,
    noTools: 'all',
    customTools,
  });
  if (signal.aborted) {
    session.dispose();
    signal.throwIfAborted();
  }
  // An existing transcript may have deactivated some still-authorized tools. The role defines
  // the current allowlist, not historical toggles. The SDK's allowlist also blocks other tools.
  try {
    session.setActiveToolsByName(tools);
  } catch (error) {
    session.dispose();
    throw error;
  }
  // The hosted view displays this exact session. Only Manager may replace a runtime.
  const runtime = new AgentSessionRuntime(
    session,
    services,
    () => {
      throw new Error('Dokana sessions cannot be replaced through Pi');
    },
    services.diagnostics,
    modelFallbackMessage,
  );

  function emit(event: AgentEvent) {
    options.event(event);
  }
  function flushText(current: Run) {
    clearTimeout(current.textTimer);
    current.textTimer = undefined;
    const delta = current.text;
    current.text = '';
    if (delta) emit({ type: 'text', runId: current.id, delta });
  }
  function bufferText(current: Run, delta: string) {
    current.text += delta;
    if (current.text.length >= TEXT_CHUNK_MAX) {
      flushText(current);
    } else {
      current.textTimer ??= setTimeout(() => {
        try {
          flushText(current);
        } catch (error) {
          options.fault(error);
        }
      }, TEXT_FLUSH_MS);
    }
  }
  function queue(input: AgentInput) {
    // Don't call prompt/sendCustomMessage to steer: their idle paths can start a second run
    // and their asynchronous preflight can cross the settlement boundary.
    if (input.kind === 'user') {
      session.agent.steer({
        role: 'user',
        content: [{ type: 'text', text: input.text }],
        timestamp: Date.now(),
      });
    } else {
      session.agent.steer({
        role: 'custom',
        ...agentMessage(input.message),
        timestamp: Date.now(),
      });
    }
  }
  function observe(current: Run) {
    if (!current.observations.size) return;
    for (const entry of locked.manager.getBranch().reverse()) {
      if (entry.type !== 'custom_message') continue;
      const message = readDelivery(entry, 'history');
      if (!message || !current.observations.delete(message.id)) continue;
      emit({ type: 'observed', runId: current.id, message, point: locked.point() });
      if (!current.observations.size) break;
    }
  }
  function onEvent(event: AgentSessionEvent) {
    const current = run;
    if (!current) return;
    const runId = current.id;
    // SDK message_end is emitted before appendMessage/appendCustomMessageEntry. Take proof
    // from the persisted tree at the next event, not the just-emitted message_end.
    observe(current);
    switch (event.type) {
      case 'agent_start':
        if (current.aborted) session.agent.abort();
        if (current.started) break;
        current.started = true;
        for (const input of current.pending.splice(0)) queue(input);
        emit({ type: 'started', runId });
        break;
      case 'agent_settled':
        flushText(current);
        current.settled = true;
        current.aborted ||= event.aborted;
        break;
      case 'turn_start':
        current.body = undefined;
        current.error = undefined;
        break;
      case 'message_update':
        if (event.assistantMessageEvent.type === 'text_delta')
          bufferText(current, event.assistantMessageEvent.delta);
        break;
      case 'message_end': {
        const message = event.message;
        if (message.role === 'custom') {
          const delivery = readDelivery(message);
          const expected = delivery && current.mail.get(delivery.id);
          if (
            delivery &&
            delivery.from === expected?.from &&
            delivery.to === expected.to &&
            delivery.text === expected.text
          ) {
            current.observations.set(delivery.id, delivery);
          }
        } else if (message.role === 'assistant') {
          current.body =
            message.stopReason === 'stop'
              ? message.content
                  .flatMap((part) => (part.type === 'text' ? [part.text] : []))
                  .join('')
                  .trim()
              : undefined;
          current.error =
            message.stopReason === 'error' || message.stopReason === 'length'
              ? (message.errorMessage ?? `Model stopped: ${message.stopReason}`)
              : undefined;
          current.aborted ||= message.stopReason === 'aborted';
        }
        break;
      }
      case 'tool_execution_start':
        flushText(current);
        emit({ type: 'tool_start', runId, callId: event.toolCallId, name: event.toolName });
        break;
      case 'tool_execution_end':
        flushText(current);
        emit({
          type: 'tool_end',
          runId,
          callId: event.toolCallId,
          name: event.toolName,
          isError: event.isError,
          ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
        });
        break;
    }
  }
  const unsubscribe = session.subscribe(onEvent);

  async function execute(current: Run, input: AgentInput) {
    try {
      if (!current.aborted && !closing) {
        if (!session.model) throw new Error('No model selected');
        if (input.kind === 'user') {
          await session.prompt(input.text, {
            expandPromptTemplates: false,
            preflightResult: () => {
              if (current.aborted) void session.abort().catch(options.fault);
            },
          });
        } else {
          await session.sendCustomMessage(agentMessage(input.message), { triggerTurn: true });
        }
      }
    } catch (error) {
      current.error = problem(error);
      current.body = undefined;
    }
    try {
      flushText(current);
      observe(current);
      const { id: runId, aborted } = current;
      const point = locked.point();
      emit({
        type: 'settled',
        runId,
        point,
        aborted,
        ...(!aborted && current.body && !current.error ? { body: current.body } : {}),
        ...(!aborted && (!current.body || current.error)
          ? { error: current.error ?? 'Session settled without a final assistant text' }
          : {}),
      });
      // A steer not pulled by an aborted/failed turn must not leak into another run.
      session.clearQueue();
      run = undefined;
      emit({ type: 'idle', runId });
    } catch (error) {
      options.fault(error);
    }
  }

  function validateInput(value: unknown): asserts value is AgentInput {
    const input = value as Partial<AgentInput> | null;
    if (typeof input?.runId === 'string' && input.runId.trim()) {
      if (input.kind === 'user' && typeof input.text === 'string' && input.text.trim()) return;
      if (input.kind === 'mail') {
        const message = input.message;
        if (
          typeof message?.from === 'string' &&
          message.to === id &&
          readDelivery(agentMessage(message))
        )
          return;
      }
    }
    throw new RpcError('Invalid Agent Worker input', 'not-applied', 'INPUT');
  }

  function abort() {
    if (run) {
      run.aborted = true;
      run.pending.length = 0;
      session.clearQueue();
      // ACK the abort request, not the SDK/provider teardown. idle follows when execute ends.
      void session.abort().catch(options.fault);
    }
  }
  return {
    runtime,
    admit(input: unknown) {
      validateInput(input);
      if (closing || run || !session.isIdle)
        throw new RpcError('Agent Worker unavailable for admission', 'not-applied', 'BUSY');
      const current: Run = {
        id: input.runId,
        started: false,
        settled: false,
        aborted: false,
        body: undefined,
        error: undefined,
        text: '',
        textTimer: undefined,
        pending: [],
        observations: new Map(),
        mail: new Map(),
        done: Promise.resolve(),
      };
      if (input.kind === 'mail') current.mail.set(input.message.id, input.message);
      run = current;
      // Give the transport the reply turn before starting SDK/provider work.
      current.done = new Promise<void>((resolve) => setImmediate(resolve)).then(() =>
        execute(current, input),
      );
    },
    steer(input: unknown) {
      validateInput(input);
      if (closing || run?.id !== input.runId || run.aborted || run.settled)
        throw new RpcError('No matching run available to steer', 'not-applied', 'STALE_RUN');
      if (input.kind === 'mail') {
        if (run.mail.has(input.message.id))
          throw new RpcError('Message already admitted', 'not-applied', 'DUPLICATE');
        run.mail.set(input.message.id, input.message);
      }
      if (run.started) queue(input);
      else run.pending.push(input);
    },
    abort,
    gate() {
      closing = true;
      abort();
    },
    async close() {
      closing = true;
      try {
        const current = run;
        try {
          if (current) flushText(current);
        } finally {
          abort();
          await current?.done;
        }
        await modelRuntime.settleCredentialWrites();
      } finally {
        unsubscribe();
        session.dispose();
      }
    },
  };
}
