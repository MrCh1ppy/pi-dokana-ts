import type { SessionId } from '../core/engine.js';
import type { Point, RoleSpec } from '../core/wire.js';

export interface AgentPrepare {
  workspace: string;
  file: string;
  agentDir: string;
  role: RoleSpec;
  defaultModel?: RoleSpec['model'];
  mode: 'new' | 'existing';
  /** Omitted selects the physical tip; null selects the empty branch. */
  leaf?: string | null;
}

export type AgentPrepared = Point & { branch: string | null };

export interface AgentActivation {
  id: SessionId;
  parent?: SessionId;
}

export type { AgentInput, AgentEvent, AgentToolCall } from '../pi/worker-protocol.js';

export interface AgentWorkerIdentity {
  epoch: string;
  generation: string;
}

export const ROOT_BOOTSTRAP = 'dokana.root.bootstrap.v1';

export function agentWorkerEpoch({ epoch, generation }: AgentWorkerIdentity): string {
  if (typeof epoch !== 'string' || !epoch || typeof generation !== 'string' || !generation)
    throw new Error('Invalid Agent Runtime identity');
  return JSON.stringify([epoch, generation]);
}
