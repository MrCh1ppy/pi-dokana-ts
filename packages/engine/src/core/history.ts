import { existsSync, readFileSync, realpathSync } from 'node:fs';
import type { Delivery } from './engine.js';

export interface Position { file: string; pi: string; leaf: string | null }
interface Entry { id: string; parentId: string | null; type: string; message?: {role: string; content: unknown}; customType?: string; content?: unknown }

/** Read only. SessionManager.open() may create/repair a file, so never use it to probe evidence. */
export function history(file: string, pi: string, workspace: string, leaf?: string | null) {
  if (!existsSync(file)) return undefined;
  const lines = readFileSync(file, 'utf8').trimEnd().split('\n');
  const header = JSON.parse(lines.shift() ?? '') as {type: string; id: string; cwd: string; version: number};
  if (header.type !== 'session' || header.version !== 3 || header.id !== pi || realpathSync(header.cwd) !== workspace) throw new Error('Pi history identity mismatch');
  const entries = lines.map(line => JSON.parse(line) as Entry);
  const byId = new Map(entries.map(e => [e.id, e]));
  if (byId.size !== entries.length) throw new Error('Duplicate history entry');
  const active = new Set<string>();
  const tip = leaf === undefined ? entries.at(-1)?.id ?? null : leaf;
  let id = tip;
  while (id !== null) {
    const e = byId.get(id);
    if (!e || active.has(id)) throw new Error('Invalid history branch');
    active.add(id); id = e.parentId;
  }
  return { tip, active, evidence(m: Delivery, anchor: string | null, custom: boolean) {
    if (anchor && !active.has(anchor)) return 'wrong branch';
    let match: string | undefined;
    for (const e of entries) {
      const content = e.type === 'message' && e.message?.role === 'user' ? e.message.content
        : e.type === 'custom_message' && e.customType === 'dokana' ? e.content : undefined;
      const text = typeof content === 'string' ? content : Array.isArray(content)
        ? (content as {type: string; text?: string}[]).filter(b => b.type === 'text').map(b => b.text).join('') : '';
      if (!text.includes(m.id)) continue;
      let candidate: Partial<Delivery>;
      try { candidate = JSON.parse(text) as Partial<Delivery>; } catch { continue; }
      if (candidate.id !== m.id) continue;
      if (custom !== (e.type === 'custom_message')) return 'wrong message kind';
      if (match || candidate.from !== m.from || candidate.to !== m.to || candidate.text !== m.text) return 'conflicting message ID';
      if (!active.has(e.id)) return 'message on another branch';
      if (anchor) {
        let parent = e.parentId;
        while (parent && parent !== anchor) parent = byId.get(parent)?.parentId ?? null;
        if (parent !== anchor) return 'message predates attempt';
      }
      match = 'written to context';
    }
    return match ?? 'not in history';
  } };
}
