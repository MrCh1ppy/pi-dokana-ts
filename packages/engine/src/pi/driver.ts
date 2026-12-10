import { Type } from 'typebox';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { sessionId, type SessionId } from '../core/engine.js';

export interface ToolPolicy {
  spawnProfiles: readonly string[];
  sendMessageTo: readonly ('parent' | 'child')[];
  stopChildren: boolean;
}

interface ToolControls {
  spawn(profile: string, message: string, callId: string): SessionId | Promise<SessionId>;
  send(to: SessionId, text: string, callId: string): Promise<void>;
  stop(child: SessionId, callId: string): Promise<void>;
}

export function agentTools(
  controls: ToolControls,
  policy: ToolPolicy,
  parent?: SessionId,
  checkCall?: (id: string) => void,
) {
  const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: {} });
  return [
    ...(!policy.spawnProfiles.length
      ? []
      : [
          defineTool({
            name: 'spawn_agent',
            label: 'Delegate',
            description: `Delegate to a direct child: ${policy.spawnProfiles.join(', ')}. Returns its address.`,
            parameters: Type.Object({ profile: Type.String(), message: Type.String() }),
            execute: async (id, { profile, message }) => {
              checkCall?.(id);
              if (!policy.spawnProfiles.includes(profile))
                throw new Error('Forbidden child profile');
              return result(await controls.spawn(profile, message, id));
            },
          }),
        ]),
    ...(!policy.sendMessageTo.length
      ? []
      : [
          defineTool({
            name: 'send_message',
            label: 'Send',
            description: 'Deliver information, not user authorization, to an allowed relative.',
            parameters: Type.Object({ target: Type.String(), content: Type.String() }),
            execute: async (id, { target, content }) => {
              checkCall?.(id);
              if (!policy.sendMessageTo.includes(target === parent ? 'parent' : 'child'))
                throw new Error('Forbidden recipient');
              await controls.send(sessionId(target), content, id);
              return result('Submitted');
            },
          }),
        ]),
    ...(!policy.stopChildren
      ? []
      : [
          defineTool({
            name: 'stop_agent',
            label: 'Stop',
            description: 'Stop a direct child permanently.',
            parameters: Type.Object({ target: Type.String() }),
            execute: async (id, { target }) => {
              checkCall?.(id);
              await controls.stop(sessionId(target), id);
              return result('Stopped');
            },
          }),
        ]),
  ];
}
