import type { Delivery, SessionId } from '../core/engine.js';
import type { Point } from '../core/wire.js';

export type AgentInput = { runId: string } & (
  | { kind: 'user'; text: string }
  | { kind: 'mail'; message: Delivery }
);

export type AgentEvent = { runId: string } & (
  | { type: 'started' | 'idle' }
  | { type: 'text'; delta: string }
  | { type: 'tool_start'; name: string; callId: string }
  | { type: 'tool_end'; name: string; callId: string; isError: boolean; durationMs?: number }
  | { type: 'observed'; message: Delivery; point: Point }
  | { type: 'settled'; point: Point; body?: string; error?: string; aborted: boolean }
);

export type AgentToolCall = { runId: string; callId: string } & (
  | { type: 'spawn'; profile: string; message: string }
  | { type: 'send'; target: SessionId; content: string }
  | { type: 'stop'; target: SessionId }
);
