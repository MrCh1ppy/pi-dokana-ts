import type { Actor, Delivery, SessionId, MessageId } from './engine.js';
import type { Position } from './history.js';
export interface Identity {
  workspace: string;
  root: SessionId;
  file: string;
  branch: string | null;
}
export interface StoredActor extends Omit<Actor, 'parent'> {
  parent: SessionId | null;
  pi: SessionId | null;
  cursor: string | null;
  createdDuring: MessageId | null;
  /** Explicit NEW initialization; absent on migrated/unproven unbound sessions. */
  unboundNew?: true;
}
export interface StoredAcceptance {
  /** `null` without `acceptedNew` is legacy/unproven, not an empty branch. */
  acceptedLeaf: string | null;
  acceptedNew?: true;
  /** Physical history at verification, absent on migrated and NEW-init letters. */
  acceptedFile?: string;
  acceptedPi?: SessionId;
  acceptedPrefix?: number;
}
export interface Letter extends Delivery, StoredAcceptance {
  seq: number;
  kind: 'send' | 'result';
  trigger: MessageId | null;
  retryOf: MessageId | null;
  state: 'pending' | 'attempted' | 'context' | 'done' | 'needs_review' | 'abandoned';
  anchor: string | null;
  reason: string | null;
  attemptFile: string | null;
  attemptPi: SessionId | null;
  resultId: MessageId | null;
}
export type Change = Readonly<
  | { type: 'message'; sessionId: SessionId; messageId: MessageId; state: Letter['state'] }
  | { type: 'session'; sessionId: SessionId; state: 'created' | 'stopped' }
>;
export interface Store {
  close(): void;
  tx<T>(action: () => T): T;
  actor(id: SessionId): StoredActor | undefined;
  actors(): StoredActor[];
  letters(): Letter[];
  inbox(id: SessionId): Letter[];
  next(id: SessionId): Letter | undefined;
  create(
    child: SessionId,
    parent: SessionId,
    profile: string | null,
    trigger: MessageId | null,
  ): void;
  descendants(child: SessionId): { id: SessionId; stopped: boolean }[];
  stop(child: SessionId): void;
  insert(
    from: SessionId,
    to: SessionId,
    text: string,
    kind: Letter['kind'],
    trigger: MessageId | null,
    retryOf?: MessageId | null,
  ): MessageId;
  review(id: MessageId, reason: string): void;
  observe(id: MessageId, to: SessionId, match?: Delivery): boolean;
  saveHistory(id: SessionId, pos: Position | null): void;
  attempt(m: Letter, pos: Position): void;
  abandon(m: Letter, reason: string): void;
  settle(
    actor: StoredActor,
    ids: readonly MessageId[],
    body: string | undefined,
    cursor: string | null,
  ): void;
}
