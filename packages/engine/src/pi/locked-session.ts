import { randomUUID } from 'node:crypto';
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import {
  CURRENT_SESSION_VERSION,
  SessionManager,
  type SessionHeader,
} from '@earendil-works/pi-coding-agent';
import { sessionId } from '../core/engine.js';
import type { Point } from '../core/wire.js';

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Invalid Pi history record');
  return value as Record<string, unknown>;
}

/** Never give Pi's repairing loader an empty file, old version, or skipped/torn record. */
function validate(bytes: Buffer, workspace: string) {
  const lines = decoder.decode(bytes).split('\n');
  if (lines.pop() !== '') throw new Error('Pi history has an incomplete final line');
  const header = object(JSON.parse(lines.shift() ?? '') as unknown);
  if (
    header['type'] !== 'session' ||
    header['version'] !== CURRENT_SESSION_VERSION ||
    typeof header['cwd'] !== 'string' ||
    !isAbsolute(header['cwd']) ||
    realpathSync(header['cwd']) !== workspace ||
    typeof header['timestamp'] !== 'string'
  )
    throw new Error('Invalid Pi history header or workspace');
  const pi = sessionId(header['id']);
  const ids = new Set<string>();
  let tip: string | null = null;
  for (const line of lines) {
    const entry = object(JSON.parse(line) as unknown);
    const { type, id, parentId, timestamp } = entry;
    if (
      typeof type !== 'string' ||
      !type ||
      type === 'session' ||
      typeof id !== 'string' ||
      !id ||
      ids.has(id) ||
      (parentId !== null && (typeof parentId !== 'string' || !ids.has(parentId))) ||
      typeof timestamp !== 'string'
    )
      throw new Error('Invalid Pi history entry or ancestry');
    ids.add(id);
    tip = id;
  }
  return { pi, tip, ids };
}

/** Caller owns the Storage-managed exclusive writer lock until this Runtime is disposed. */
export function openLockedSession(
  workspace: string,
  file: string,
  mode: 'new' | 'existing',
  leaf?: string | null,
) {
  if (!isAbsolute(file) || resolve(file) !== file || realpathSync(workspace) !== workspace)
    throw new Error('Runtime requires canonical workspace and session path');
  if (mode === 'new') {
    if (leaf != null) throw new Error('A new Pi history has no branch entries');
    // Pi lazily creates new files at the first conversation. Initialize only an absent file so
    // even a crash after prepare preserves its identity and subsequent SDK setup can append.
    const header: SessionHeader = {
      type: 'session',
      version: CURRENT_SESSION_VERSION,
      id: randomUUID(),
      cwd: workspace,
      timestamp: new Date().toISOString(),
    };
    writeFileSync(file, `${JSON.stringify(header)}\n`, { flag: 'wx', mode: 0o600 });
  }
  if (realpathSync(file) !== file) throw new Error('Runtime requires a canonical session path');
  if (!lstatSync(file).isFile()) throw new Error('Pi history is not a regular file');
  const fd = openSync(file, 'r');
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw new Error('Pi history is not a regular file');
    const initial = readFileSync(fd);
    const { pi, tip, ids } = validate(initial, workspace);
    if (leaf != null && !ids.has(leaf)) throw new Error('Unknown Pi history leaf');
    const manager = SessionManager.open(file, dirname(file), workspace);
    if (
      manager.getSessionFile() !== file ||
      manager.getCwd() !== workspace ||
      manager.getSessionId() !== pi ||
      manager.getLeafId() !== tip ||
      manager.getEntryCount() !== ids.size ||
      fstatSync(fd).size !== initial.length
    )
      throw new Error('Pi SDK history does not match the locked file');
    if (leaf === null) manager.resetLeaf();
    else if (leaf !== undefined) manager.branch(leaf);
    const branch =
      leaf !== undefined && manager.getEntries().some((entry) => entry.parentId === leaf)
        ? manager.appendCustomEntry('dokana.branch', pi)
        : (manager
            .getBranch()
            .findLast(
              (entry) =>
                entry.type === 'custom' &&
                entry.customType === 'dokana.branch' &&
                entry.data === pi,
            )?.id ?? null);
    let prefix = initial.length;
    const tail = Buffer.alloc(1);
    return {
      manager,
      branch,
      point(): Point {
        const current = lstatSync(file);
        if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino)
          throw new Error('Locked Pi history identity changed');
        if (current.size < prefix || !Number.isSafeInteger(current.size))
          throw new Error('Pi history prefix shrank or exceeded safe size');
        if (current.size !== prefix) {
          if (readSync(fd, tail, 0, 1, current.size - 1) !== 1 || tail[0] !== 10)
            throw new Error('Pi history has an incomplete final line');
          prefix = current.size;
        }
        return { workspace, file, pi, leaf: manager.getLeafId(), prefix };
      },
      close: () => {
        closeSync(fd);
      },
    };
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

export type LockedSession = ReturnType<typeof openLockedSession>;
