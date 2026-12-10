import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { messageId, sessionId } from '@dokana/engine';
import { Storage } from '../dist/storage/client.js';

// Frozen historical schema, rather than asking today's writer to make a database and
// then downgrading it. In particular, V3 did not store acceptedNew or unboundNew.
const v3 = `
  PRAGMA foreign_keys=ON;
  CREATE TABLE scope(workspace TEXT NOT NULL, root TEXT NOT NULL, file TEXT NOT NULL, branch TEXT) STRICT;
  CREATE TABLE sessions(id TEXT PRIMARY KEY, parent TEXT REFERENCES sessions, profile TEXT,
    history TEXT, pi TEXT, cursor TEXT, stopped INTEGER NOT NULL DEFAULT 0,
    createdDuring TEXT REFERENCES messages(id)) STRICT;
  CREATE TABLE messages(seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, "from" TEXT NOT NULL REFERENCES sessions,
    "to" TEXT NOT NULL REFERENCES sessions, text TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('send','result')),
    trigger TEXT REFERENCES messages(id), retryOf TEXT UNIQUE REFERENCES messages(id), anchor TEXT, reason TEXT,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','attempted','context','done','needs_review','abandoned')),
    attemptFile TEXT, attemptPi TEXT, resultId TEXT REFERENCES messages(id), acceptedLeaf TEXT) STRICT;
  CREATE INDEX inbox ON messages("to", state, seq);
  CREATE UNIQUE INDEX session_file ON sessions(history);
  CREATE UNIQUE INDEX pi_identity ON sessions(pi);
  PRAGMA user_version=3;
`;

await test('Storage migrates a copied v3 binding without inventing acceptance evidence', async (t) => {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dokana-migration-')));
  t.after(() => {
    rmSync(temp, { recursive: true, force: true });
  });
  const workspace = join(temp, 'workspace'),
    state = join(temp, 'state'),
    file = join(workspace, 'root.jsonl'),
    childFile = join(workspace, 'child.jsonl'),
    original = join(temp, 'before.sqlite');
  mkdirSync(workspace);
  mkdirSync(state);

  const root = sessionId('10000000-0000-4000-8000-000000000001'),
    child = sessionId('10000000-0000-4000-8000-000000000002'),
    childPi = sessionId('10000000-0000-4000-8000-000000000003'),
    unbound = sessionId('10000000-0000-4000-8000-000000000004'),
    oldSend = messageId('20000000-0000-4000-8000-000000000001'),
    oldAttempted = messageId('20000000-0000-4000-8000-000000000002'),
    oldPending = messageId('20000000-0000-4000-8000-000000000003'),
    oldChildAttempted = messageId('20000000-0000-4000-8000-000000000004'),
    oldUnboundPending = messageId('20000000-0000-4000-8000-000000000005');
  const branch = '12345678',
    leaf = '23456789',
    childLeaf = '34567890';
  const timestamp = '2026-01-01T00:00:00.000Z';
  const bytes = [
    { type: 'session', version: 3, id: root, cwd: workspace, timestamp },
    { type: 'custom', customType: 'fixture', id: branch, parentId: null, timestamp },
    { type: 'custom', customType: 'fixture', id: leaf, parentId: branch, timestamp },
  ]
    .map((line) => JSON.stringify(line) + '\n')
    .join('');
  writeFileSync(file, bytes);
  const childBytes = [
    { type: 'session', version: 3, id: childPi, cwd: workspace, timestamp },
    { type: 'custom', customType: 'fixture', id: childLeaf, parentId: null, timestamp },
  ]
    .map((line) => JSON.stringify(line) + '\n')
    .join('');
  writeFileSync(childFile, childBytes);

  {
    using db = new DatabaseSync(original);
    db.exec(v3);
    db.prepare('INSERT INTO scope VALUES(?,?,?,?)').run(workspace, root, file, branch);
    db.prepare('INSERT INTO sessions(id,history,pi,cursor) VALUES(?,?,?,?)').run(
      root,
      file,
      root,
      branch,
    );
    db.prepare('INSERT INTO sessions(id,parent,profile,history,pi,cursor) VALUES(?,?,?,?,?,?)').run(
      child,
      root,
      'reviewer',
      childFile,
      childPi,
      childLeaf,
    );
    db.prepare('INSERT INTO sessions(id,parent) VALUES(?,?)').run(unbound, root);
    db.prepare(
      `INSERT INTO messages(id,"from","to",text,kind,state) VALUES(?,?,?,?,'send','done')`,
    ).run(oldSend, root, child, 'previous work');
    db.prepare('UPDATE sessions SET createdDuring=? WHERE id=?').run(oldSend, child);
    const reply =
      db.prepare(`INSERT INTO messages(id,"from","to",text,kind,state,trigger,anchor,attemptPi,attemptFile)
      VALUES(?,?,?,?,'send',?,?,?,?,?)`);
    reply.run(
      oldAttempted,
      child,
      root,
      'interrupted reply',
      'attempted',
      oldSend,
      leaf,
      root,
      file,
    );
    reply.run(oldPending, child, root, 'queued reply', 'pending', oldSend, null, null, null);
    reply.run(
      oldChildAttempted,
      root,
      child,
      'interrupted work',
      'attempted',
      null,
      childLeaf,
      childPi,
      childFile,
    );
    reply.run(oldUnboundPending, root, unbound, 'unproven work', 'pending', null, null, null, null);
  }
  const originalBytes = readFileSync(original);
  // Historical openBoundEngine filename; the Storage worker must find this exact copy.
  const hash = createHash('sha256')
    .update(JSON.stringify([workspace, root, file, branch]))
    .digest('hex');
  const copy = join(state, `${hash}.sqlite`);
  copyFileSync(original, copy);

  const faults: Error[] = [];
  const storage = new Storage(
    randomUUID(),
    () => undefined,
    (error) => {
      faults.push(error);
    },
  );
  try {
    const identity = { workspace, root, file, branch };
    const point = { workspace, file, pi: root, leaf, prefix: Buffer.byteLength(bytes) };
    await storage.lock({ state, workspace, file });
    await storage.init(identity, point);
    assert.deepEqual(await storage.recover(point), []);
    assert.equal(await storage.next(root), undefined);
    const recovered = await storage.snapshot();
    assert.deepEqual(recovered.sessions, [
      {
        id: root,
        parent: null,
        history: file,
        pi: root,
        cursor: branch,
        stopped: false,
        createdDuring: null,
      },
      {
        id: child,
        parent: root,
        profile: 'reviewer',
        history: childFile,
        pi: childPi,
        cursor: childLeaf,
        stopped: false,
        createdDuring: oldSend,
      },
      { id: unbound, parent: root, pi: null, cursor: null, stopped: false, createdDuring: null },
    ]);
    assert.deepEqual(
      recovered.messages.map((m) => [m.id, m.from, m.to, m.text, m.state]),
      [
        [oldSend, root, child, 'previous work', 'done'],
        [oldAttempted, child, root, 'interrupted reply', 'needs_review'],
        [oldPending, child, root, 'queued reply', 'pending'],
        [oldChildAttempted, root, child, 'interrupted work', 'needs_review'],
        [oldUnboundPending, root, unbound, 'unproven work', 'needs_review'],
      ],
    );
    for (const m of recovered.messages) {
      assert.equal(m.acceptedLeaf, null);
      assert.equal(m.acceptedNew, undefined);
      assert.equal(m.acceptedFile, undefined);
      assert.equal(m.acceptedPi, undefined);
      assert.equal(m.acceptedPrefix, undefined);
      if (m.to === root) assert.equal(m.trigger, oldSend);
    }
    assert.deepEqual(
      recovered.messages.slice(1).map((m) => [m.anchor, m.attemptPi, m.attemptFile]),
      [
        [leaf, root, file],
        [null, null, null],
        [childLeaf, childPi, childFile],
        [null, null, null],
      ],
    );

    assert.match(
      recovered.messages.find((m) => m.id === oldAttempted)?.reason ?? '',
      /unknown acceptance branch/u,
    );
    const fence = { busy: false, rootIdle: true };
    await assert.rejects(
      storage.decide(oldAttempted, 'retry', 'check live branch', fence, point),
      /unknown acceptance branch/u,
    );

    // Even after the review fence is cleared, the separate unattempted row has
    // no durable acceptance proof. A candidate must not turn into a Delivery.
    await storage.decide(oldAttempted, 'abandon', 'clear review fence', fence, point);
    assert.equal((await storage.next(root))?.message.id, oldPending);
    await assert.rejects(storage.attempt(oldPending, point), /unknown acceptance branch/u);
    const after = await storage.snapshot();
    assert.deepEqual(after.sessions, recovered.sessions);
    assert.equal(after.messages.length, recovered.messages.length);
    assert.deepEqual(
      after.messages.find((m) => m.id === oldPending),
      recovered.messages.find((m) => m.id === oldPending),
    );
    // No JSONL or identity can substantiate acceptance for this legacy child.
    // A manual retry must not fabricate a replacement, a history, or a NEW flag.
    assert.equal(await storage.next(unbound), undefined);
    await assert.rejects(
      storage.decide(oldUnboundPending, 'retry', 'check missing history', fence),
      /Unsafe retry/u,
    );
    assert.deepEqual(await storage.snapshot(), after);

    // In contrast, preserve the operator decision for an old attempt with a
    // surviving, independently verified child file and ancestry.
    const decision = await storage.decide(
      oldChildAttempted,
      'retry',
      'verified child history',
      fence,
    );
    assert.equal(decision.recipient, child);
    assert.ok(decision.replacement);
    const retry = (await storage.next(child))?.message;
    assert.ok(retry);
    assert.equal(retry.id, decision.replacement);
    assert.equal(retry.retryOf, oldChildAttempted);
    assert.equal(retry.acceptedLeaf, childLeaf);
    assert.equal(retry.acceptedNew, undefined);
    assert.equal(retry.acceptedFile, childFile);
    assert.equal(retry.acceptedPi, childPi);
    assert.equal(retry.acceptedPrefix, Buffer.byteLength(childBytes));
  } finally {
    await storage.close();
  }
  assert.deepEqual(faults, []);
  {
    using db = new DatabaseSync(copy, { readOnly: true });
    assert.equal(db.prepare('PRAGMA user_version').get()?.['user_version'], 4);
    const scope = db.prepare('SELECT * FROM scope').all();
    assert.deepEqual(
      scope.map((row) => ({ ...row })),
      [{ workspace, root, file, branch }],
    );
  }
  assert.deepEqual(readFileSync(original), originalBytes);
  assert.equal(readFileSync(file, 'utf8'), bytes);
  assert.equal(readFileSync(childFile, 'utf8'), childBytes);
});
