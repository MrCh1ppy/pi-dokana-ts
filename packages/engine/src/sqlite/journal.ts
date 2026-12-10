import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SQLOutputValue } from 'node:sqlite';
import { messageId, sessionId } from '../core/engine.js';
import type { Delivery, MessageId, SessionId } from '../core/engine.js';
import type { Store, Identity, Letter, StoredActor, Change } from '../core/store.js';
import type { Position } from '../core/history.js';
function optionalMessage(value: unknown) {
  return value === null ? null : messageId(value);
}
function letter(row: Record<string, SQLOutputValue>): Letter {
  const state = row['state'],
    kind = row['kind'];
  if (kind !== 'send' && kind !== 'result') throw new Error('Invalid message kind');
  if (
    state !== 'pending' &&
    state !== 'attempted' &&
    state !== 'context' &&
    state !== 'done' &&
    state !== 'abandoned' &&
    state !== 'needs_review'
  )
    throw new Error('Invalid message state');
  const nullable = (key: string) => (row[key] === null ? null : String(row[key]));
  return {
    seq: Number(row['seq']),
    id: messageId(row['id']),
    from: sessionId(row['from']),
    to: sessionId(row['to']),
    text: String(row['text']),
    kind,
    state,
    trigger: optionalMessage(row['trigger']),
    retryOf: optionalMessage(row['retryOf']),
    resultId: optionalMessage(row['resultId']),
    anchor: nullable('anchor'),
    acceptedLeaf: nullable('acceptedLeaf'),
    reason: nullable('reason'),
    attemptFile: nullable('attemptFile'),
    attemptPi: row['attemptPi'] === null ? null : sessionId(row['attemptPi']),
  };
}

export class Journal implements Store {
  private readonly db: DatabaseSync;
  private transactionEvents?: Change[];
  constructor(
    path: string,
    identity: Identity,
    private readonly acceptedLeaf: (to: SessionId) => string | null,
    private readonly publish: (event: Change) => void,
  ) {
    this.db = new DatabaseSync(path);
    try {
      // SQLite keeps the exclusive file lock across commits. The kernel drops it
      // on close or process death; never unlink a PID file or steal a lease.
      this.db.exec(
        'PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON',
      );
      this.tx(() => {
        const version = this.db.prepare('PRAGMA user_version').get()?.['user_version'];
        if (version === 0) {
          this.db
            .exec(`CREATE TABLE scope(workspace TEXT NOT NULL, root TEXT NOT NULL, file TEXT NOT NULL, branch TEXT) STRICT;
            CREATE TABLE sessions(id TEXT PRIMARY KEY, parent TEXT REFERENCES sessions, profile TEXT,
              history TEXT, pi TEXT, cursor TEXT, stopped INTEGER NOT NULL DEFAULT 0) STRICT;
            CREATE TABLE messages(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, "from" TEXT NOT NULL REFERENCES sessions,
              "to" TEXT NOT NULL REFERENCES sessions, text TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('send','result')),
              trigger TEXT REFERENCES messages(id), retryOf TEXT UNIQUE REFERENCES messages(id), anchor TEXT, reason TEXT,
              state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','attempted','context','done','needs_review','abandoned'))) STRICT;
            CREATE INDEX inbox ON messages("to", state, seq); PRAGMA user_version=1`);
          this.db
            .prepare('INSERT INTO scope VALUES(?,?,?,?)')
            .run(identity.workspace, identity.root, identity.file, identity.branch);
          this.db
            .prepare('INSERT INTO sessions(id,history,pi,cursor) VALUES(?,?,?,?)')
            .run(identity.root, identity.file, identity.root, identity.branch);
        } else if (version !== 1 && version !== 2 && version !== 3)
          throw new Error('Unsupported engine database version');
        if (
          !this.db
            .prepare('SELECT 1 FROM scope WHERE workspace=? AND root=? AND file=? AND branch IS ?')
            .get(identity.workspace, identity.root, identity.file, identity.branch)
        )
          throw new Error('Engine identity mismatch');
        if (version === 0 || version === 1)
          this.db.exec(`ALTER TABLE sessions ADD COLUMN createdDuring TEXT REFERENCES messages(id);
          ALTER TABLE messages ADD COLUMN attemptFile TEXT; ALTER TABLE messages ADD COLUMN attemptPi TEXT;
          ALTER TABLE messages ADD COLUMN resultId TEXT REFERENCES messages(id);
          CREATE UNIQUE INDEX IF NOT EXISTS session_file ON sessions(history); CREATE UNIQUE INDEX IF NOT EXISTS pi_identity ON sessions(pi);
           PRAGMA user_version=2`);
        // Older schemas cannot prove where the root was at acceptance. Do not
        // manufacture that evidence from an attempt made at a later leaf.
        if (version !== 3)
          this.db.exec('ALTER TABLE messages ADD COLUMN acceptedLeaf TEXT; PRAGMA user_version=3');
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  tx<T>(action: () => T): T {
    this.db.exec('BEGIN EXCLUSIVE');
    const events: Change[] = [];
    this.transactionEvents = events;
    let value: T;
    try {
      value = action();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      delete this.transactionEvents;
    }
    for (const event of events) this.publish(event);
    return value;
  }
  private emit(event: Change) {
    if (this.transactionEvents) this.transactionEvents.push(event);
    else this.publish(event);
  }
  private changed(id: MessageId, to: SessionId, state: Letter['state']) {
    this.emit({ type: 'message', sessionId: to, messageId: id, state });
  }
  close() {
    this.db.close();
  }
  create(child: SessionId, parent: SessionId, profile: string | null, trigger: MessageId | null) {
    this.db
      .prepare('INSERT INTO sessions(id,parent,profile,createdDuring) VALUES(?,?,?,?)')
      .run(child, parent, profile, trigger);
    this.emit({ type: 'session', sessionId: child, state: 'created' });
  }
  descendants(child: SessionId) {
    return this.db
      .prepare(
        `WITH RECURSIVE descendants(id,stopped) AS (
    SELECT id,stopped FROM sessions WHERE parent=? UNION ALL SELECT s.id,s.stopped FROM sessions s JOIN descendants d ON s.parent=d.id
    ) SELECT id,stopped FROM descendants ORDER BY id`,
      )
      .all(child)
      .map((row) => ({ id: sessionId(row['id']), stopped: Boolean(row['stopped']) }));
  }
  stop(child: SessionId) {
    if (
      this.db.prepare('UPDATE sessions SET stopped=1 WHERE id=? AND stopped=0').run(child).changes
    )
      this.emit({ type: 'session', sessionId: child, state: 'stopped' });
    for (const row of this.db
      .prepare(
        `UPDATE messages SET state='abandoned',reason='Recipient stopped' WHERE "to"=? AND state NOT IN ('done','abandoned') RETURNING id`,
      )
      .all(child))
      this.changed(messageId(row['id']), child, 'abandoned');
  }
  review(id: MessageId, reason: string) {
    const row = this.db
      .prepare(
        `UPDATE messages SET state='needs_review',reason=? WHERE id=? AND state IN ('pending','attempted','context') RETURNING "to"`,
      )
      .get(reason, id);
    if (row) this.changed(id, sessionId(row['to']), 'needs_review');
  }
  observe(id: MessageId, to: SessionId, match?: Delivery) {
    const changed = this.db
      .prepare(
        `UPDATE messages SET state='context' WHERE id=? AND "to"=? AND state='attempted' AND (? IS NULL OR ("from"=? AND text=?))`,
      )
      .run(id, to, match?.from ?? null, match?.from ?? null, match?.text ?? null).changes;
    if (changed) this.changed(id, to, 'context');
    return Boolean(changed);
  }
  saveHistory(id: SessionId, pos: Position | null) {
    this.db
      .prepare('UPDATE sessions SET history=?,pi=? WHERE id=?')
      .run(pos?.file ?? null, pos?.pi ?? null, id);
  }
  attempt(m: Letter, pos: Position) {
    this.db
      .prepare(
        "UPDATE messages SET state='attempted',anchor=?,attemptFile=?,attemptPi=? WHERE id=?",
      )
      .run(pos.leaf, pos.file, pos.pi, m.id);
    this.changed(m.id, m.to, 'attempted');
  }
  abandon(m: Letter, reason: string) {
    this.db.prepare("UPDATE messages SET state='abandoned',reason=? WHERE id=?").run(reason, m.id);
    this.changed(m.id, m.to, 'abandoned');
  }
  private session(row: Record<string, SQLOutputValue>): StoredActor {
    return {
      id: sessionId(row['id']),
      parent: row['parent'] === null ? null : sessionId(row['parent']),
      stopped: Boolean(row['stopped']),
      ...(row['profile'] ? { profile: String(row['profile']) } : {}),
      ...(row['history'] ? { history: String(row['history']) } : {}),
      pi: row['pi'] === null ? null : sessionId(row['pi']),
      cursor: row['cursor'] as string | null,
      createdDuring: optionalMessage(row['createdDuring']),
    };
  }
  actors() {
    return this.db
      .prepare('SELECT * FROM sessions ORDER BY rowid')
      .all()
      .map((row) => this.session(row));
  }
  actor(id: SessionId) {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id=?').get(id);
    return row && this.session(row);
  }
  letters(): Letter[] {
    return this.db.prepare('SELECT * FROM messages ORDER BY seq').all().map(letter);
  }
  inbox(id: SessionId): Letter[] {
    return this.db.prepare('SELECT * FROM messages WHERE "to"=? ORDER BY seq').all(id).map(letter);
  }
  next(id: SessionId) {
    const row = this.db
      .prepare(
        `SELECT * FROM messages WHERE "to"=? AND state='pending' AND NOT EXISTS
    (SELECT 1 FROM messages WHERE "to"=? AND state='needs_review') ORDER BY seq LIMIT 1`,
      )
      .get(id, id);
    return row && letter(row);
  }
  insert(
    from: SessionId,
    to: SessionId,
    text: string,
    kind: Letter['kind'],
    trigger: MessageId | null,
    retryOf: MessageId | null = null,
  ) {
    const id = messageId(randomUUID());
    this.db
      .prepare(
        'INSERT INTO messages(id,"from","to",text,kind,trigger,retryOf,acceptedLeaf) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(id, from, to, text, kind, trigger, retryOf, this.acceptedLeaf(to));
    this.changed(id, to, 'pending');
    return id;
  }
  settle(
    actor: StoredActor,
    ids: readonly MessageId[],
    body: string | undefined,
    cursor: string | null,
  ) {
    this.tx(() => {
      if (!ids.length) return;
      for (const id of ids) {
        const result = this.db
          .prepare(`UPDATE messages SET state=?,reason=? WHERE id=? AND "to"=? AND state='context'`)
          .run(
            body ? 'done' : 'needs_review',
            body ? null : 'No successful settlement',
            id,
            actor.id,
          );
        if (!result.changes) throw new Error('Settlement input mismatch');
        this.changed(id, actor.id, body ? 'done' : 'needs_review');
      }
      this.db.prepare('UPDATE sessions SET cursor=? WHERE id=?').run(cursor, actor.id);
      if (body && actor.parent) {
        const parent = this.db.prepare('SELECT stopped FROM sessions WHERE id=?').get(actor.parent);
        if (parent?.['stopped']) throw new Error('Parent stopped');
        const resultId = this.insert(actor.id, actor.parent, body, 'result', ids[0] ?? null);
        for (const id of ids)
          this.db.prepare('UPDATE messages SET resultId=? WHERE id=?').run(resultId, id);
      }
    });
  }
}
