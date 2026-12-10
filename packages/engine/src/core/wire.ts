import type { SessionId } from './engine.js';

export interface Point {
  workspace: string;
  file: string;
  pi: SessionId;
  leaf: string | null;
  prefix: number | null;
}

export interface RoleSpec {
  name: string;
  prompt: string;
  model?: { provider: string; id: string };
  thinking?: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
  tools: readonly string[];
  capabilities: {
    spawnProfiles: readonly string[];
    sendMessageTo: readonly ('parent' | 'child')[];
    stopChildren: boolean;
  };
}
