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

export function agentWorkerEpoch({ epoch, generation }: AgentWorkerIdentity): string {
  if (!epoch || !generation) throw new Error('Invalid Agent Worker identity');
  return JSON.stringify([epoch, generation]);
}
