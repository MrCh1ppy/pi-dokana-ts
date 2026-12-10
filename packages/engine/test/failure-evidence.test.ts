import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { sessionId } from '@dokana/engine';
import type { Change, Delivery, Identity, Point, SessionId } from '@dokana/engine';
import { Storage } from '../dist/storage/client.js';
import { failureTemp } from './fixtures/failure-temp.js';

const timestamp = '2026-01-01T00:00:00.000Z';
const jsonl = (record: object) => `${JSON.stringify({ ...record, timestamp })}\n`;
const header = (workspace: string, id: SessionId) =>
  jsonl({ type: 'session', version: 3, cwd: workspace, id });
const entry = (id: string, parentId: string | null) =>
  jsonl({
    type: 'custom',
    customType: 'fixture',
    data: 'café 🧪',
    id,
    parentId,
  });
const envelope = (id: string, parentId: string | null, details: Delivery) =>
  jsonl({
    type: 'custom_message',
    customType: 'dokana',
    id,
    parentId,
    details,
    display: true,
    content: `from @${details.from}\n${details.text}`,
  });

function fixture(t: TestContext) {
  const f = failureTemp();
  const root = sessionId(randomUUID());
  const file = join(f.sessionDir, 'root.jsonl');
  const anchor = 'initial-anchor';
  const initial = header(f.workspace, root) + entry(anchor, null);
  writeFileSync(file, initial, { flag: 'wx' });
  const identity: Identity = { workspace: f.workspace, root, file, branch: anchor };
  const point: Point = {
    workspace: f.workspace,
    file,
    pi: root,
    leaf: anchor,
    prefix: Buffer.byteLength(initial),
  };
  const changes: Change[] = [];
  const faults: Error[] = [];
  const clients: Storage[] = [];
  t.after(async () => {
    try {
      await Promise.allSettled(clients.map((client) => client.close()));
    } finally {
      f.remove();
    }
  });
  return {
    f,
    root,
    point,
    initial,
    changes,
    faults,
    open: async () => {
      const client = new Storage(
        randomUUID(),
        (change) => changes.push(change),
        (fault) => faults.push(fault),
      );
      clients.push(client);
      await client.lock({ file, workspace: f.workspace, state: f.state });
      await client.init(identity, point);
      assert.deepEqual(await client.recover(point), []);
      return client;
    },
  };
}

const cases = [
  ['complete proof inside prefix, torn physical tail ignored', 'proven', 'done', null],
  ['matching recorded mail lives beyond prefix', 'future-mail', 'needs_review', /not in history/u],
  [
    'prefix cuts a record in half although physical file is complete',
    'split-line',
    'needs_review',
    /Incomplete Pi JSONL prefix/u,
  ],
  [
    'reported target leaf is beyond a complete prefix',
    'future-leaf',
    'needs_review',
    /Invalid history branch/u,
  ],
] as const;

for (const [title, mode, state, rejection] of cases) {
  await test(`E4: ${title}`, { timeout: 10_000 }, async (t) => {
    const { root, point, initial, changes, faults, open } = fixture(t);
    const storage = await open();
    const child = await storage.spawn(root, 'reviewer');
    const id = await storage.send(child, root, 'synthetic evidence 🧪', null, point);
    const delivery = await storage.attempt(id, point);
    assert.equal(await storage.observe(root, delivery), true);
    const leaf = 'written-mail';
    const mailLine = envelope(leaf, point.leaf, delivery);
    const base = Buffer.byteLength(initial);
    const confirmed: Point = { ...point, leaf, prefix: base + Buffer.byteLength(mailLine) };
    let tail = '';
    if (mode === 'proven') {
      tail = '{"type":"torn';
    } else if (mode === 'future-mail') {
      confirmed.prefix = base;
      confirmed.leaf = point.leaf;
    } else if (mode === 'split-line') {
      confirmed.prefix = base + Math.floor(Buffer.byteLength(mailLine) / 2);
    } else {
      confirmed.leaf = 'future-target';
      tail = entry(confirmed.leaf, leaf);
    }
    appendFileSync(point.file, mailLine + tail);
    const physical = readFileSync(point.file);
    assert.ok(confirmed.prefix !== null && confirmed.prefix < physical.length);
    await storage.settle(root, confirmed, [id], { mode: 'context', outcome: 'success' });
    const after = await storage.snapshot();
    assert.equal(after.messages.length, 1);
    assert.equal(after.messages[0]?.state, state);
    if (rejection) assert.match(after.messages[0].reason ?? '', rejection);
    else assert.equal(after.messages[0].reason, null);
    assert.equal(
      after.sessions.find((actor) => actor.id === root)?.cursor,
      rejection ? point.leaf : leaf,
    );
    assert.deepEqual(
      changes
        .filter((event) => event.type === 'message' && event.messageId === id)
        .map((event) => event.state),
      ['pending', 'attempted', 'context', state],
    );
    assert.deepEqual(faults, []);
    assert.deepEqual(
      readFileSync(point.file),
      physical,
      'evidence reads never repair/truncate JSONL',
    );
  });
}

await test(
  'S1: result insert failure rolls back context settlement and publishes no staged event',
  { timeout: 10_000 },
  async (t) => {
    const { f, root, point, changes, faults, open } = fixture(t);
    await (await open()).close();
    const journal = f.journal();
    {
      using db = new DatabaseSync(journal);
      // This fault is after the context->done update and child cursor write, but before COMMIT.
      db.exec(`CREATE TRIGGER fail_test_result BEFORE INSERT ON messages
      WHEN NEW.kind='result' AND NEW.text='synthetic result rollback'
      BEGIN SELECT RAISE(ABORT, 'synthetic result insert failed'); END;`);
    }
    const storage = await open();
    const child = await storage.spawn(root, 'reviewer', 'synthetic input');
    const pending = await storage.next(child);
    assert.ok(pending);
    const pi = sessionId(randomUUID());
    const file = join(f.sessionDir, 'child.jsonl');
    const initial = header(f.workspace, pi);
    writeFileSync(file, initial, { flag: 'wx' });
    const childPoint: Point = {
      file,
      pi,
      workspace: f.workspace,
      leaf: null,
      prefix: Buffer.byteLength(initial),
    };
    const delivery = await storage.attempt(pending.message.id, childPoint);
    assert.equal(await storage.observe(child, delivery), true);
    const confirmedLeaf = 'child-mail';
    appendFileSync(file, envelope(confirmedLeaf, null, delivery));
    const at: Point = { ...childPoint, leaf: confirmedLeaf, prefix: readFileSync(file).length };
    const before = await storage.snapshot();
    const changeCount = changes.length;
    assert.equal(before.messages[0]?.state, 'context');
    assert.equal(before.sessions.find((actor) => actor.id === child)?.cursor, null);
    await assert.rejects(
      storage.settle(
        child,
        at,
        [delivery.id],
        {
          mode: 'result',
          target: root,
          outcome: 'success',
          body: 'synthetic result rollback',
        },
        point,
      ),
      { message: 'synthetic result insert failed', outcome: 'not-applied' },
    );
    assert.deepEqual(
      await storage.snapshot(),
      before,
      'neither staged settlement nor cursor/result survived',
    );
    assert.deepEqual(
      changes.slice(changeCount),
      [],
      'no change emitted for a rolled-back transaction',
    );
    assert.deepEqual(faults, [], 'a proven rollback is not a channel fault');
    await storage.close();
    {
      using db = new DatabaseSync(journal, { readOnly: true });
      const rows = db.prepare('SELECT state,kind,resultId FROM messages').all();
      assert.deepEqual(
        rows.map((row) => [row['state'], row['kind'], row['resultId']]),
        [['context', 'send', null]],
      );
      assert.equal(
        db.prepare('SELECT cursor FROM sessions WHERE id=?').get(child)?.['cursor'],
        null,
      );
    }
  },
);
