import type { MessageId, SessionId, Delivery } from '../core/engine.js';
import type { Change, Identity, Letter, StoredActor } from '../core/store.js';
import type { Point } from '../core/wire.js';

export type { Change };
export interface LockOptions {
  state: string;
  workspace: string;
  file: string;
}
export interface Completion {
  mode: 'context' | 'result';
  outcome: 'success' | 'failed' | 'cancelled';
  /** Trusted final text from Manager’s matching run event; not rederived from JSONL. */
  body?: string;
  target?: SessionId;
}
export interface DecisionFence {
  busy: boolean;
  rootIdle: boolean;
}
export interface Decision {
  recipient: SessionId;
  replacement?: MessageId;
}
export interface Snapshot {
  sessions: StoredActor[];
  messages: Letter[];
}
export interface Candidate {
  actor: StoredActor;
  message: Letter;
}
/** Opaque, single-use proof that Storage sealed business before supervised close. */
export type StorageReleaseTicket = string;

export interface StorageCommands {
  lock(options: LockOptions): void;
  init(identity: Identity, root: Point): void;
  recover(root: Point): SessionId[];
  snapshot(): Snapshot;
  spawn(from: SessionId, profile?: string, text?: string, trigger?: MessageId | null): SessionId;
  send(
    from: SessionId,
    to: SessionId,
    text: string,
    trigger?: MessageId | null,
    accepted?: Point,
  ): MessageId;
  stop(from: SessionId, child: SessionId, fenced: readonly SessionId[]): void;
  bind(id: SessionId, at: Point): void;
  next(to: SessionId): Candidate | undefined;
  attempt(id: MessageId, recipient: Point): Delivery;
  observe(to: SessionId, message: Delivery): boolean;
  settle(
    to: SessionId,
    at: Point,
    ids: readonly MessageId[],
    completion: Completion,
    targetPoint?: Point,
  ): SessionId | undefined;
  interrupt(to: SessionId, reason: string, at?: Point, pending?: MessageId): void;
  decide(
    id: MessageId,
    choice: 'retry' | 'abandon',
    reason: string,
    fence: DecisionFence,
    at?: Point,
  ): Decision;
}
