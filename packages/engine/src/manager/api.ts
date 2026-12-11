import type { MessageId, SessionId } from '../core/engine.js';
import type { TimingSink } from '../core/metrics.js';
import type { Change, Letter, StoredActor } from '../core/store.js';
import type { RoleSpec } from '../core/wire.js';

export interface OpenDokanaOptions {
  workspace: string;
  state: string;
  agentDir: string;
  sessionDir: string;
  sessionFile?: string;
  branchLeaf?: string;
  entry: RoleSpec;
  profile(name: string): RoleSpec;
  defaultModel?: { provider: string; id: string };
  timing?: TimingSink;
}

export type RunOutcome = 'success' | 'failed' | 'cancelled';
interface RunIdentity {
  sessionId: SessionId;
  generation: number;
}
export type DokanaChange =
  | Change
  | (RunIdentity &
      (
        | { type: 'text'; text: string }
        | { type: 'tool_start' | 'tool_end'; name: string; callId: string }
        | { type: 'run_start' }
        | { type: 'run_end'; outcome: RunOutcome; reason?: string }
        | { type: 'session_fault'; message: string }
      ))
  | { type: 'fault'; message: string };
export type DokanaEvent = Readonly<DokanaChange & { engineEpoch: string; sequence: number }>;

export interface DokanaRun {
  readonly sessionId: SessionId;
  readonly generation: number;
  /** The bounded tail of assistant text projected by this engine. */
  readonly text: string;
  readonly outcome?: RunOutcome;
  /** A display-safe summary for a failed run, not the raw provider error. */
  readonly reason?: string;
}

export interface DokanaInspection {
  readonly engineEpoch: string;
  readonly sequence: number;
  readonly sessions: readonly StoredActor[];
  readonly messages: readonly Letter[];
  readonly busy: readonly SessionId[];
  readonly runs: readonly DokanaRun[];
  readonly fault?: string;
}

export interface Dokana {
  readonly root: SessionId;
  readonly branch: string | null;
  prompt(id: SessionId, text: string): Promise<void>;
  interrupt(id: SessionId): Promise<void>;
  inspect(): Promise<DokanaInspection>;
  subscribe(fn: (event: DokanaEvent) => void): () => void;
  decide(
    id: MessageId,
    choice: 'retry' | 'abandon',
    reason: string,
  ): Promise<MessageId | undefined>;
  close(): Promise<void>;
}
