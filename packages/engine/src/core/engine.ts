declare const category: unique symbol;
export type SessionId = string & { readonly [category]: 'session' };
export type MessageId = string & { readonly [category]: 'message' };
export type InstanceToken = symbol;
export function sessionId(value: unknown): SessionId {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid session ID');
  return value as SessionId;
}
export function messageId(value: unknown): MessageId {
  if (typeof value !== 'string' || !value.trim()) throw new Error('Invalid message ID');
  return value as MessageId;
}
export interface Actor {
  profile?: string;
  id: SessionId;
  parent: SessionId;
  history?: string;
  stopped: boolean;
}

export interface Delivery {
  id: MessageId;
  from: SessionId;
  to: SessionId;
  text: string;
}
export interface Controls {
  spawn(profile?: string, message?: string): SessionId;
  send(to: SessionId, text: string): Promise<void>;
  stop(child: SessionId): Promise<void>;
}
export interface Instance {
  position?(): { workspace: string; file: string; pi: SessionId; leaf: string | null };
  history: string;
  idle(): boolean;
  submit(message: Delivery): Promise<void>;
  close(): Promise<void>;
}
export type OpenInstance = (
  actor: Actor,
  controls: Controls,
  events: {
    settled(body: string | undefined): void;
    observed(messageId: MessageId): void;
    idle(): void;
    error(error: unknown): void;
  },
) => Promise<Instance>;
