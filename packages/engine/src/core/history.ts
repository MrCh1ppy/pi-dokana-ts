import type { Delivery, SessionId } from './engine.js';
export interface Position {
  file: string;
  pi: SessionId;
  leaf: string | null;
}
export type ReadHistory = (
  file: string,
  pi: SessionId,
  workspace: string,
  leaf?: string | null,
) =>
  | {
      active: ReadonlySet<string>;
      linear: boolean;
      evidence(m: Delivery, anchor: string | null): string;
    }
  | undefined;
