// Historical main-thread Pi session driver for reference tests only.
import { access } from 'node:fs/promises';
import {
  createAgentSession,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { CreateAgentSessionOptions, ToolDefinition } from '@earendil-works/pi-coding-agent';
import {
  sessionId,
  type Actor,
  type OpenInstance,
  type SessionId,
} from '../../dist/core/engine.js';
import { agentMessage, readDelivery } from '../../dist/core/mail.js';
import { childResourceLoader } from '../../dist/pi/child-resources.js';
import { agentTools, type ToolPolicy } from '../../dist/pi/driver.js';

export function piDriver(
  options: Pick<CreateAgentSessionOptions, 'model' | 'modelRuntime'> & {
    cwd: string;
    agentDir: string;
    sessionDir: string;
    onEvent?: (actor: SessionId, type: string, name?: string, callId?: string) => void;
    configure?: (actor: Actor) => Pick<CreateAgentSessionOptions, 'model' | 'thinkingLevel'> & {
      prompt?: string;
      tools?: ToolDefinition[];
      builtinTools?: readonly string[];
      policy?: ToolPolicy;
    };
  },
): OpenInstance {
  return async (actor, controls, events) => {
    const { cwd, sessionDir } = options;
    const config = options.configure?.(actor);
    if (actor.history) await access(actor.history); // SessionManager.open can create a missing file.
    const manager = actor.history
      ? SessionManager.open(actor.history, sessionDir, cwd)
      : SessionManager.create(cwd, sessionDir);
    const history = manager.getSessionFile();
    if (!history) throw new Error('Missing Pi session path');
    const settingsManager = SettingsManager.inMemory({ steeringMode: 'all' });
    const resourceLoader = childResourceLoader(
      `Your address is ${actor.id}. Your final answer goes to your parent ${actor.parent}.\n${config?.prompt ?? ''}`,
    );
    const customTools = [
      ...agentTools(
        controls,
        config?.policy ?? { spawnProfiles: [], sendMessageTo: [], stopChildren: false },
        actor.parent,
      ),
      ...(config?.tools ?? []),
    ];
    if (new Set(customTools.map((t) => t.name)).size !== customTools.length)
      throw new Error('Duplicate tool');
    const { session } = await createAgentSession({
      ...options,
      ...config,
      sessionManager: manager,
      resourceLoader,
      settingsManager,
      customTools,
      tools: [...customTools.map((tool) => tool.name), ...(config?.builtinTools ?? [])],
    });
    let body: string | undefined;
    const unsubscribe = session.subscribe((event) => {
      if (event.type === 'tool_execution_start' || event.type === 'tool_execution_end')
        options.onEvent?.(actor.id, event.type, event.toolName, event.toolCallId);
      if (event.type === 'agent_start' || event.type === 'agent_settled')
        options.onEvent?.(actor.id, event.type);
      if (event.type === 'message_start' && event.message.role === 'custom') {
        const m = readDelivery(event.message);
        if (m?.to === actor.id) events.observed(m.id);
      }
      if (event.type === 'agent_start' || event.type === 'turn_start') body = undefined;
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        body =
          event.message.stopReason === 'stop'
            ? event.message.content
                .filter((block) => block.type === 'text')
                .map((block) => block.text)
                .join('')
                .trim()
            : undefined;
      }
      if (event.type === 'agent_settled') {
        if (!event.aborted && !body)
          events.error(new Error('Session settled without a final assistant text'));
        events.settled(event.aborted ? undefined : body);
        body = undefined;
        void session.waitForIdle().then(
          () => {
            events.idle();
          },
          (error: unknown) => {
            events.error(error);
          },
        );
      }
    });
    return {
      history,
      position: () => ({
        workspace: manager.getCwd(),
        file: history,
        pi: sessionId(manager.getSessionId()),
        leaf: manager.getLeafId(),
      }),
      idle: () => session.isIdle,
      submit(message) {
        void session
          .sendCustomMessage(agentMessage(message), { triggerTurn: true, deliverAs: 'steer' })
          .catch((error: unknown) => {
            events.error(error);
            events.idle();
          });
        return Promise.resolve();
      },
      async close() {
        unsubscribe();
        try {
          if (!session.isIdle) await session.abort();
        } finally {
          session.dispose();
        }
      },
    };
  };
}
