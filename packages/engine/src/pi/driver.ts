import { access } from 'node:fs/promises';
import { Type } from 'typebox';
import { createAgentSession, DefaultResourceLoader, defineTool, SessionManager, SettingsManager } from '@earendil-works/pi-coding-agent';
import type { CreateAgentSessionOptions } from '@earendil-works/pi-coding-agent';
import type { Controls, OpenInstance } from '../core/engine.js';

export function agentTools(controls: Controls) {
  const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
  return [
    defineTool({ name: 'spawn', label: 'Spawn', description: 'Create a direct child and return its address. Use send to start it.',
      parameters: Type.Object({}), execute: () => Promise.resolve(result(controls.spawn())) }),
    defineTool({ name: 'send', label: 'Send', description: 'Deliver text to your parent or a direct child. Final answers always go to the parent.',
      parameters: Type.Object({ to: Type.String(), text: Type.String() }), execute: async (_id, { to, text }) => {
        await controls.send(to, text);
        return result('Submitted');
      } }),
    defineTool({ name: 'stop', label: 'Stop', description: 'Stop a direct child permanently.',
      parameters: Type.Object({ to: Type.String() }), execute: async (_id, { to }) => {
        await controls.stop(to);
        return result('Stopped');
      } }),
  ];
}

export function piDriver(options: Pick<CreateAgentSessionOptions, 'model' | 'modelRuntime'> & {
  cwd: string; agentDir: string; sessionDir: string;
}): OpenInstance {
  return async (actor, controls, events) => {
    const { cwd, agentDir, sessionDir } = options;
    if (actor.history) await access(actor.history); // SessionManager.open can create a missing file.
    const manager = actor.history ? SessionManager.open(actor.history, sessionDir, cwd) : SessionManager.create(cwd, sessionDir);
    const history = manager.getSessionFile();
    if (!history) throw new Error('Missing Pi session path');
    const settingsManager = SettingsManager.inMemory({ steeringMode: 'all', followUpMode: 'all' });
    const resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager,
      noExtensions: true, disabledBuiltinExtensions: ['mcp', 'codemode'], noSkills: true, noPromptTemplates: true,
      noThemes: true, noContextFiles: true, systemPrompt: `Your address is ${actor.id}. Your final answer goes to your parent ${actor.parent}.`, appendSystemPrompt: [] });
    await resourceLoader.reload();
    const customTools = agentTools(controls);
    const { session } = await createAgentSession({ ...options, sessionManager: manager, resourceLoader, settingsManager,
      customTools, tools: customTools.map(tool => tool.name) });
    let body: string | undefined;
    const submitted = new Map<string, string>();
    const unsubscribe = session.subscribe(event => {
      if (event.type === 'message_start' && event.message.role === 'user') {
        const content = event.message.content;
        const input = typeof content === 'string' ? content : content.filter(block => block.type === 'text').map(block => block.text).join('');
        const id = submitted.get(input);
        if (id) { submitted.delete(input); events.observed(id); }
      }
      if (event.type === 'agent_start' || event.type === 'turn_start') body = undefined;
      if (event.type === 'message_end' && event.message.role === 'assistant') {
        body = event.message.stopReason === 'stop'
          ? event.message.content.filter(block => block.type === 'text').map(block => block.text).join('').trim() : undefined;
      }
      if (event.type === 'agent_settled') {
        if (!event.aborted && !body) events.error(new Error('Session settled without a final assistant text'));
        events.settled(event.aborted ? undefined : body);
        body = undefined;
        void session.waitForIdle().then(() => { events.idle(); }, (error: unknown) => { events.error(error); });
      }
    });
    return { history, idle: () => session.isIdle,
      submit(message) {
        const input = JSON.stringify(message);
        submitted.set(input, message.id);
        const admission = Promise.withResolvers<undefined>();
        let admitted = false;
        void session.prompt(input, { expandPromptTemplates: false, streamingBehavior: 'followUp',
          preflightResult(disposition) {
            if (disposition === 'handled') admission.reject(new Error('Input intercepted'));
            else { admitted = true; admission.resolve(undefined); }
          },
        }).catch((error: unknown) => {
          if (admitted) events.error(error); else admission.reject(error);
          events.idle();
        });
        return admission.promise;
      },
      async close() {
        unsubscribe();
        try { if (!session.isIdle) await session.abort(); } finally { session.dispose(); }
      },
    };
  };
}
