import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { SQLOutputValue } from 'node:sqlite';
import { messageId, sessionId } from '../core/engine.js';
import type { Delivery, MessageId, SessionId } from '../core/engine.js';
import type {
  Store,
  Identity,
  Letter,
  StoredActor,
  StoredAcceptance,
  Change,
} from '../core/store.js';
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
    ...(row['acceptedNew'] === 1 ? { acceptedNew: true } : {}),
    ...(typeof row['acceptedFile'] === 'string' ? { acceptedFile: row['acceptedFile'] } : {}),
    ...(typeof row['acceptedPi'] === 'string' ? { acceptedPi: sessionId(row['acceptedPi']) } : {}),
    ...(typeof row['acceptedPrefix'] === 'number' ? { acceptedPrefix: row['acceptedPrefix'] } : {}),
    reason: nullable('reason'),
    attemptFile: nullable('attemptFile'),
    attemptPi: row['attemptPi'] === null ? null : sessionId(row['attemptPi']),
  };
}

export class UncertainJournalError extends Error {}

export class Journal implements Store {
  private readonly db: DatabaseSync;
  private transactionEvents?: Change[];
  constructor(
    path: string,
    identity: Identity,
    private readonly acceptedLeaf: (to: SessionId) => string | null,
    private readonly publish: (event: Change) => void,
    private readonly initialEvidence = false,
    verify?: (root: StoredActor) => void,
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
        } else if (
          version !== 1 &&
          version !== 2 &&
          version !== 3 &&
          !(initialEvidence && version === 4)
        )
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
        if (version === 0 || version === 1 || version === 2)
          this.db.exec('ALTER TABLE messages ADD COLUMN acceptedLeaf TEXT; PRAGMA user_version=3');
        if (initialEvidence && version !== 4)
          this.db.exec(`ALTER TABLE sessions ADD COLUMN unboundNew INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE messages ADD COLUMN acceptedNew INTEGER NOT NULL DEFAULT 0;
            ALTER TABLE messages ADD COLUMN acceptedFile TEXT; ALTER TABLE messages ADD COLUMN acceptedPi TEXT;
            ALTER TABLE messages ADD COLUMN acceptedPrefix INTEGER; PRAGMA user_version=4`);
        const root = this.actor(identity.root);
        if (!root) throw new Error('Missing root session');
        verify?.(root);
      });
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  tx<T>(action: () => T): T {
    if (this.transactionEvents) return action();
    this.db.exec('BEGIN EXCLUSIVE');
    const events: Change[] = [];
    this.transactionEvents = events;
    let value: T;
    try {
      value = action();
      this.db.exec('COMMIT');
    } catch (error) {
      try {
        this.db.exec('ROLLBACK');
      } catch (rollback) {
        throw new UncertainJournalError('SQLite rollback not confirmed', {
          cause: new AggregateError([error, rollback]),
        });
      }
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
    if (this.initialEvidence) this.markNew(child);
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
  markNew(id: SessionId) {
    this.db.prepare('UPDATE sessions SET unboundNew=1 WHERE id=? AND history IS NULL').run(id);
  }
  attempt(m: Letter, pos: Position) {
    const row = this.db
      .prepare(
        "UPDATE messages SET state='attempted',anchor=?,attemptFile=?,attemptPi=? WHERE id=? AND state='pending' RETURNING id",
      )
      .get(pos.leaf, pos.file, pos.pi, m.id);
    if (!row) throw new Error('Message is not pending');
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
      ...(row['unboundNew'] === 1 && row['history'] === null ? { unboundNew: true } : {}),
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
  letter(id: MessageId) {
    const row = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id);
    return row && letter(row);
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
    proof: StoredAcceptance = { acceptedLeaf: this.acceptedLeaf(to) },
  ) {
    const id = messageId(randomUUID());
    this.db
      .prepare(
        'INSERT INTO messages(id,"from","to",text,kind,trigger,retryOf,acceptedLeaf) VALUES(?,?,?,?,?,?,?,?)',
      )
      .run(id, from, to, text, kind, trigger, retryOf, proof.acceptedLeaf);
    if (this.initialEvidence)
      this.db
        .prepare(
          'UPDATE messages SET acceptedNew=?,acceptedFile=?,acceptedPi=?,acceptedPrefix=? WHERE id=?',
        )
        .run(
          proof.acceptedNew ? 1 : 0,
          proof.acceptedFile ?? null,
          proof.acceptedPi ?? null,
          proof.acceptedPrefix ?? null,
          id,
        );
    this.changed(id, to, 'pending');
    return id;
  }
  settle(
    actor: StoredActor,
    ids: readonly MessageId[],
    body: string | undefined,
    cursor: string | null,
  ) {
    this.complete(
      actor,
      ids,
      cursor,
      body ? null : 'No successful settlement',
      body && actor.parent
        ? { to: actor.parent, body, acceptedLeaf: this.acceptedLeaf(actor.parent) }
        : undefined,
    );
  }
  complete(
    actor: StoredActor,
    ids: readonly MessageId[],
    cursor: string | null,
    failure: string | null,
    result?: StoredAcceptance & { to: SessionId; body: string },
  ) {
    this.tx(() => {
      if (!ids.length) return;
      for (const id of ids) {
        const result = this.db
          .prepare(`UPDATE messages SET state=?,reason=? WHERE id=? AND "to"=? AND state='context'`)
          .run(failure === null ? 'done' : 'needs_review', failure, id, actor.id);
        if (!result.changes) throw new Error('Settlement input mismatch');
        this.changed(id, actor.id, failure === null ? 'done' : 'needs_review');
      }
      this.db.prepare('UPDATE sessions SET cursor=? WHERE id=?').run(cursor, actor.id);
      if (result) {
        if (this.actor(result.to)?.stopped !== false) throw new Error('Result recipient not live');
        const resultId = this.insert(
          actor.id,
          result.to,
          result.body,
          'result',
          ids[0] ?? null,
          null,
          result,
        );
        for (const id of ids)
          this.db.prepare('UPDATE messages SET resultId=? WHERE id=?').run(resultId, id);
      }
    });
  }
}
