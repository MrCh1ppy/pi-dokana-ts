import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
} from 'node:fs';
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

function indexEntries(lines: string[], strict: boolean) {
  const entries = lines.map((line) => {
    const value = JSON.parse(line) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value))
      throw new Error('Invalid history entry');
    const e = value as Entry;
    if (
      typeof e.id !== 'string' ||
      !e.id ||
      (e.parentId !== null && (typeof e.parentId !== 'string' || !e.parentId)) ||
      typeof e.type !== 'string'
    )
      throw new Error('Invalid history entry');
    return e;
  });
  if (strict) {
    const preceding = new Set<string>();
    for (const e of entries) {
      if (!e.type || e.type === 'session' || (e.parentId !== null && !preceding.has(e.parentId)))
        throw new Error('Invalid history ancestry');
      preceding.add(e.id);
    }
  }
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
  const setupOnly = entries.every(
    (e) => e.type === 'model_change' || e.type === 'thinking_level_change',
  );
  return { byId, byMessage, last: entries.at(-1)?.id ?? null, setupOnly };
}

function parse(bytes: Buffer, strict = false) {
  const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const lines = (strict ? text.slice(0, -1) : text.trimEnd()).split('\n');
  const header = JSON.parse(lines.shift() ?? '') as {
    type: string;
    id: string;
    cwd: string;
    version: number;
  };
  const parsed = (() => {
    try {
      return { index: indexEntries(lines, strict) };
    } catch (error) {
      // Preserve the identity check's priority over errors in the entries.
      return { error };
    }
  })();
  const snapshot: ParsedHistory & { setupOnly: boolean } = {
    setupOnly: parsed.index?.setupOnly === true,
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

/** A supplied extent is the writer's byte watermark, not the current size of the file.
 * Do not even read bytes written after that watermark. Without an extent this is an
 * offline inspection, suitable only for recovery or after a quiescence fence.
 */
export function readStableHistory(file: string, prefix?: number) {
  if (prefix !== undefined && (!Number.isSafeInteger(prefix) || prefix <= 0))
    throw new Error('Invalid Pi history prefix');
  let fd: number;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' && prefix === undefined) return;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Pi history is not a regular file');
    const { size } = stat;
    const length = prefix ?? size;
    if (length > size) throw new Error('Pi history is shorter than the confirmed prefix');
    const bytes = Buffer.allocUnsafe(length);
    for (let used = 0; used < length; ) {
      const n = readSync(fd, bytes, used, length - used, used);
      if (!n) throw new Error('Pi history was truncated while reading');
      used += n;
    }
    if (bytes.at(-1) !== 0x0a) throw new Error('Incomplete Pi JSONL prefix');
    return { ...parse(bytes, true).snapshot, prefix: length };
  } finally {
    closeSync(fd);
  }
}
