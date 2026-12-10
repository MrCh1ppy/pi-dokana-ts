import type { Delivery, SessionId } from './engine.js';
export interface Position {
  file: string;
  pi: SessionId;
  leaf: string | null;
}
export interface HistoryTree {
  active: ReadonlySet<string>;
  linear: boolean;
  evidence(m: Delivery, anchor: string | null): string;
}

export interface ParsedHistory {
  project(pi: SessionId, workspace: string, leaf?: string | null): HistoryTree;
}

export type ReadHistory = (file: string) => ParsedHistory | undefined;
