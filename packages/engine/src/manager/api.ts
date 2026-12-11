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
  runId: string;
}
export type DokanaChange =
  | Change
  | (Omit<RunIdentity, 'runId'> & { runId?: string } & (
        | { type: 'text'; text: string }
        | { type: 'tool_start' | 'tool_end'; name: string; callId: string }
        | { type: 'run_start' }
        | { type: 'run_end'; outcome: RunOutcome; reason?: string }
      ))
  | ({ type: 'session_fault'; message: string } & Omit<RunIdentity, 'runId'> & { runId?: string })
  | { type: 'fault'; message: string };
export type DokanaEvent = Readonly<DokanaChange & { engineEpoch: string; sequence: number }>;

export interface DokanaRun {
  readonly sessionId: SessionId;
  readonly generation: number;
  /** Present on Manager projections; optional for legacy consumers' local views. */
  readonly runId?: string;
  /** The bounded tail of assistant text projected by this engine. */
  readonly text: string;
  readonly outcome?: RunOutcome;
  /** A display-safe summary for a failed run, not the raw provider error. */
  readonly reason?: string;
}

export type UserSubmit = Readonly<
  {
    requestId: string;
    sessionId: SessionId;
    text: string;
  } & ({ mode: 'prompt' } | { mode: 'steer'; expectedRunId: string; expectedGeneration: number })
>;

export type AdmissionReceipt = Readonly<
  RunIdentity & {
    requestId: string;
    disposition: 'started' | 'steered';
  }
>;

export interface ManagedDokana<Release = void> extends Omit<Dokana, 'close' | 'inspect'> {
  /** Choose admission inside the recipient lane; explicit steer never retargets. */
  submit(request: UserSubmit): Promise<AdmissionReceipt>;
  inspect(): Promise<
    DokanaInspection & { readonly runs: readonly (DokanaRun & { readonly runId: string })[] }
  >;
  close(): Promise<Release>;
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
