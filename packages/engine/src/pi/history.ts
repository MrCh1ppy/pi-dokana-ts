import { readFileSync, realpathSync } from 'node:fs';
import type { ParsedHistory, ReadHistory } from '../core/history.js';
import { readDelivery } from '../core/mail.js';
interface Entry {
  id: string;
  parentId: string | null;
  type: string;
  customType?: string;
  content?: unknown;
  details?: { id?: unknown };
}

function indexEntries(lines: string[]) {
  const entries = lines.map((line) => JSON.parse(line) as Entry);
  const byId = new Map(entries.map((e) => [e.id, e]));
  if (byId.size !== entries.length) throw new Error('Duplicate history entry');
  const byMessage = new Map<string, Entry[]>();
  for (const e of entries) {
    const id = e.details?.id;
    if (typeof id !== 'string') continue;
    const candidates = byMessage.get(id);
    if (candidates) candidates.push(e);
    else byMessage.set(id, [e]);
  }
  return { byId, byMessage, last: entries.at(-1)?.id ?? null };
}

function parse(bytes: Buffer) {
  const lines = bytes.toString('utf8').trimEnd().split('\n');
  const header = JSON.parse(lines.shift() ?? '') as {
    type: string;
    id: string;
    cwd: string;
    version: number;
  };
  const parsed = (() => {
    try {
      return { index: indexEntries(lines) };
    } catch (error) {
      // Preserve the identity check's priority over errors in the entries.
      return { error };
    }
  })();
  const snapshot: ParsedHistory = {
    project(pi, workspace, leaf) {
      if (
        header.type !== 'session' ||
        header.version !== 3 ||
        header.id !== pi ||
        realpathSync(header.cwd) !== workspace
      )
        throw new Error('Pi history identity mismatch');
      if (!parsed.index) throw parsed.error;
      const { byId, byMessage, last } = parsed.index;
      const tip = leaf === undefined ? last : leaf;
      const active = new Set<string>();
      let id = tip;
      while (id !== null) {
        const e = byId.get(id);
        if (!e || active.has(id)) throw new Error('Invalid history branch');
        active.add(id);
        id = e.parentId;
      }
      return {
        active,
        linear: active.size === byId.size,
        evidence(m, anchor) {
          if (anchor && !active.has(anchor)) return 'wrong branch';
          let match: string | undefined;
          for (const e of byMessage.get(m.id) ?? []) {
            if (e.type !== 'custom_message' || e.customType !== 'dokana')
              return 'wrong message kind';
            const candidate = readDelivery(e, 'history');
            if (
              match ||
              candidate?.from !== m.from ||
              candidate.to !== m.to ||
              candidate.text !== m.text
            )
              return 'conflicting message ID';
            if (!active.has(e.id)) return 'message on another branch';
            if (anchor) {
              let parent = e.parentId;
              while (parent && parent !== anchor) parent = byId.get(parent)?.parentId ?? null;
              if (parent !== anchor) return 'message predates attempt';
            }
            match = 'written to context';
          }
          return match ?? 'not in history';
        },
      };
    },
  };
  return { snapshot, cacheable: !!parsed.index };
}

/** Read only. SessionManager.open() may create/repair a file, so never use it to probe evidence. */
export function createHistoryReader(): ReadHistory {
  let cached: { file: string; bytes: Buffer; snapshot: ParsedHistory } | undefined;
  return (file) => {
    let bytes: Buffer;
    try {
      bytes = readFileSync(file);
    } catch (error) {
      cached = undefined;
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw error;
    }
    if (cached?.file === file && cached.bytes.equals(bytes)) return cached.snapshot;

    cached = undefined;
    const { snapshot, cacheable } = parse(bytes);
    if (cacheable) cached = { file, bytes, snapshot };
    return snapshot;
  };
}
