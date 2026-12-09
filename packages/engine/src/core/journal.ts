import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Actor, Delivery } from './engine.js';

export interface Identity { workspace: string; root: string; file: string; branch: string | null }
export interface StoredActor extends Actor { pi: string | null; cursor: string | null }
export interface Letter extends Delivery {
  seq: number; kind: 'send' | 'result'; trigger: string | null; retryOf: string | null;
  state: 'pending' | 'attempted' | 'context' | 'done' | 'needs_review' | 'abandoned';
  anchor: string | null; reason: string | null;
}

export class Journal {
  readonly db: DatabaseSync;
  constructor(path: string, identity: Identity) {
    this.db = new DatabaseSync(path);
    try {
      // SQLite keeps the exclusive file lock across commits. The kernel drops it
      // on close or process death; never unlink a PID file or steal a lease.
      this.db.exec('PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON');
      this.tx(() => {
        const version = this.db.prepare('PRAGMA user_version').get()?.['user_version'];
        if (version === 0) {
          this.db.exec(`CREATE TABLE scope(workspace TEXT NOT NULL, root TEXT NOT NULL, file TEXT NOT NULL, branch TEXT) STRICT;
            CREATE TABLE sessions(id TEXT PRIMARY KEY, parent TEXT REFERENCES sessions, profile TEXT,
              history TEXT, pi TEXT, cursor TEXT, stopped INTEGER NOT NULL DEFAULT 0) STRICT;
            CREATE TABLE messages(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, "from" TEXT NOT NULL REFERENCES sessions,
              "to" TEXT NOT NULL REFERENCES sessions, text TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('send','result')),
              trigger TEXT REFERENCES messages(id), retryOf TEXT UNIQUE REFERENCES messages(id), anchor TEXT, reason TEXT,
              state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','attempted','context','done','needs_review','abandoned'))) STRICT;
            CREATE INDEX inbox ON messages("to", state, seq); PRAGMA user_version=1`);
          this.db.prepare('INSERT INTO scope VALUES(?,?,?,?)').run(identity.workspace, identity.root, identity.file, identity.branch);
          this.db.prepare('INSERT INTO sessions(id,history,pi,cursor) VALUES(?,?,?,?)').run(identity.root, identity.file, identity.root, identity.branch);
        } else if (version !== 1) throw new Error('Unsupported engine database version');
        if (!this.db.prepare('SELECT 1 FROM scope WHERE workspace=? AND root=? AND file=? AND branch IS ?')
          .get(identity.workspace, identity.root, identity.file, identity.branch)) throw new Error('Engine identity mismatch');
      });
    } catch (error) { this.db.close(); throw error; }
  }
  tx<T>(action: () => T): T {
    this.db.exec('BEGIN EXCLUSIVE');
    try { const value = action(); this.db.exec('COMMIT'); return value; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  actors(): StoredActor[] {
    return this.db.prepare('SELECT * FROM sessions ORDER BY rowid').all().map(row => ({
      id: String(row['id']), parent: String(row['parent'] ?? ''), stopped: Boolean(row['stopped']),
      ...(row['profile'] ? { profile: String(row['profile']) } : {}), ...(row['history'] ? { history: String(row['history']) } : {}),
      pi: row['pi'] as string | null, cursor: row['cursor'] as string | null,
    }));
  }
  letters(): Letter[] { return this.db.prepare('SELECT * FROM messages ORDER BY seq').all() as unknown as Letter[]; }
  insert(from: string, to: string, text: string, kind: Letter['kind'], trigger: string | null, retryOf: string | null = null) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO messages(id,"from","to",text,kind,trigger,retryOf) VALUES(?,?,?,?,?,?,?)')
      .run(id, from, to, text, kind, trigger, retryOf);
    return id;
  }
  settle(actor: StoredActor, ids: readonly string[], body: string | undefined, cursor: string | null) {
    this.tx(() => {
      if (!ids.length) return;
      for (const id of ids) {
        const result = this.db.prepare(`UPDATE messages SET state=?,reason=? WHERE id=? AND "to"=? AND state='context'`)
          .run(body ? 'done' : 'needs_review', body ? null : 'No successful settlement', id, actor.id);
        if (!result.changes) throw new Error('Settlement input mismatch');
      }
      this.db.prepare('UPDATE sessions SET cursor=? WHERE id=?').run(cursor, actor.id);
      if (body && actor.parent) {
        const parent = this.db.prepare('SELECT stopped FROM sessions WHERE id=?').get(actor.parent);
        if (parent?.['stopped']) throw new Error('Parent stopped');
        this.insert(actor.id, actor.parent, body, 'result', ids[0] ?? null);
      }
    });
  }
}
