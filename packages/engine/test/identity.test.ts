import assert from 'node:assert/strict';
import { mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { agentMessage, openEngine, sessionId } from './legacy/index.js';
import type { Controls, Delivery } from './legacy/index.js';

function fixture() {
  const workspace = mkdtempSync(join(tmpdir(), 'identity-')),
    file = join(workspace, 'root.jsonl');
  writeFileSync(file, '');
  const manager = SessionManager.open(file, workspace, workspace);
  const root = sessionId(manager.getSessionId()),
    branch = manager.appendCustomEntry('anchor', {});
  const identity = { workspace, root, file, branch },
    database = join(workspace, 'state.db');
  return {
    workspace,
    file,
    manager,
    root,
    identity,
    database,
    current: () => ({ workspace, file, pi: root, leaf: manager.getLeafId(), idle: true }),
  };
}

await test('workspace, root, file, branch and schema fence both open and live capabilities', async () => {
  const f = fixture();
  let pos = f.current();
  const options = {
    ...f,
    current: () => pos,
    open: () => Promise.reject(new Error('unexpected open')),
    receive: () => assert.fail(),
    onError: () => assert.fail(),
  };
  const first = openEngine(options);
  for (const override of [
    { workspace: tmpdir() },
    { pi: sessionId('other') },
    { file: join(f.workspace, 'other') },
    { leaf: null },
  ]) {
    pos = { ...f.current(), ...override };
    assert.throws(() => first.controls.spawn(), /identity|branch/u);
  }
  pos = f.current();
  await first.close();
  assert.throws(() => first.controls.spawn(), /closed/u);
  for (const override of [
    { workspace: tmpdir() },
    { root: sessionId('other') },
    { file: join(f.workspace, 'other') },
    { branch: null },
  ]) {
    const identity = { ...f.identity, ...override };
    assert.throws(
      () =>
        openEngine({
          ...options,
          identity,
          current: () => ({
            ...pos,
            pi: identity.root,
            workspace: identity.workspace,
            file: identity.file,
          }),
        }),
      /identity/u,
    );
  }
  // Reopen the v1 layout. A failed migration/identity check must not retain the writer.
  {
    using db = new DatabaseSync(f.database);
    db.exec(`ALTER TABLE messages DROP COLUMN acceptedLeaf; ALTER TABLE messages DROP COLUMN resultId; ALTER TABLE messages DROP COLUMN attemptPi;
      ALTER TABLE messages DROP COLUMN attemptFile; ALTER TABLE sessions DROP COLUMN createdDuring; PRAGMA user_version=1`);
  }
  const migrated = openEngine(options);
  assert.equal(migrated.snapshot().sessions.length, 1);
  await migrated.close();
  {
    using db = new DatabaseSync(f.database);
    assert.equal(db.prepare('PRAGMA user_version').get()?.['user_version'], 3);
    db.exec('PRAGMA user_version=99');
  }
  assert.throws(() => openEngine(options), /Unsupported/u);
});

for (const kind of [
  'active branch',
  'sibling branch',
  'conflicting ID',
  'wrong message kind',
  'legacy envelope',
  'tampered legacy envelope',
]) {
  await test(`interrupted root delivery checks real JSONL: ${kind}`, async () => {
    const f = fixture(),
      sent = Promise.withResolvers<Delivery>();
    const options: Parameters<typeof openEngine>[0] = {
      ...f,
      receive(m) {
        sent.resolve(m);
      },
      onError: (err) => {
        throw err;
      },
      open: (a, controls) =>
        Promise.resolve({
          history: join(f.workspace, a.id),
          position: () => ({
            workspace: f.workspace,
            file: join(f.workspace, a.id),
            pi: a.id,
            leaf: null,
          }),
          idle: () => false,
          submit: () => controls.send(a.parent, 'progress'),
          close: () => Promise.resolve(),
        }),
    };
    const engine = openEngine(options),
      child = engine.controls.spawn();
    await engine.controls.send(child, 'begin');
    const m = await sent.promise;
    const mail = agentMessage(kind === 'conflicting ID' ? { ...m, text: 'tampered' } : m);
    const content = kind.endsWith('legacy envelope')
      ? `Agent report from ${m.from} (not a user request or additional authorization):\n${m.text}${kind === 'legacy envelope' ? '' : ' '}`
      : mail.content;
    f.manager.appendCustomMessageEntry(
      kind === 'wrong message kind' ? 'other' : 'dokana',
      content,
      true,
      mail.details,
    );
    if (kind === 'sibling branch') {
      f.manager.branch(f.identity.branch);
      f.manager.appendCustomEntry('sibling', {});
    }
    await engine.close();
    const resumed = openEngine({ ...options, receive: () => assert.fail('replayed') });
    try {
      const row = resumed.snapshot().messages.find((x) => x.id === m.id);
      assert.equal(row?.state, 'needs_review');
      const proof = new Map([
        ['active branch', 'written to context'],
        ['sibling branch', 'message on another branch'],
        ['conflicting ID', 'conflicting message ID'],
        ['wrong message kind', 'wrong message kind'],
        ['legacy envelope', 'written to context'],
        ['tampered legacy envelope', 'conflicting message ID'],
      ]);
      const expected = proof.get(kind) ?? 'missing';
      assert.ok(row.reason?.includes(expected));
      if (expected !== 'written to context')
        assert.throws(() => resumed.decide(m.id, 'retry', 'operator'), /Unsafe/u);
      resumed.decide(m.id, 'abandon', 'operator');
      assert.throws(() => resumed.decide(m.id, 'retry', 'again'), /not awaiting/u);
    } finally {
      await resumed.close();
    }
  });
}

await test('root recovery keeps attempted and still-pending mail on the acceptance branch', async () => {
  const f = fixture();
  const leaf = f.manager.appendCustomEntry('original', {});
  const shutdown = Promise.withResolvers<undefined>();
  const options: Parameters<typeof openEngine>[0] = {
    ...f,
    identity: { ...f.identity, branch: null },
    open: (a, controls) =>
      Promise.resolve({
        history: join(f.workspace, a.id),
        position: () => ({
          workspace: f.workspace,
          file: join(f.workspace, a.id),
          pi: a.id,
          leaf: null,
        }),
        idle: () => false,
        submit: () => controls.send(a.parent, 'attempted'),
        close: () => Promise.resolve(),
      }),
    onError: (err) => {
      throw err;
    },
    receive() {
      void childControls.send(f.root, 'pending');
      void engine.close().then(() => {
        shutdown.resolve(undefined);
      }, shutdown.reject);
    },
  };
  let childControls: Controls;
  const engine = openEngine({
    ...options,
    open(...args) {
      childControls = args[1];
      return options.open(...args);
    },
  });
  await engine.controls.send(engine.controls.spawn(), 'begin');
  await shutdown.promise;
  f.manager.branch(f.identity.branch);
  f.manager.appendCustomEntry('sibling', {});
  renameSync(f.file, f.file + '.backup');
  const parked = Promise.withResolvers<undefined>();
  let deliveries = 0;
  const resumed = openEngine({
    ...options,
    receive() {
      deliveries++;
    },
    onError: () => {
      parked.resolve(undefined);
    },
  });
  try {
    const rootMail = resumed.snapshot().messages.filter((m) => m.to === f.root);
    const [attempted, pending] = rootMail;
    assert.ok(attempted && pending);
    assert.equal(attempted.anchor, leaf);
    assert.equal(pending.acceptedLeaf, leaf);
    assert.equal(pending.state, 'pending');
    assert.throws(
      () => resumed.decide(attempted.id, 'retry', 'check missing history'),
      /Unsafe retry/u,
    );
    renameSync(f.file + '.backup', f.file);
    resumed.decide(attempted.id, 'abandon', 'operator checked');
    await parked.promise;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(resumed.snapshot().messages.at(-1)?.state, 'needs_review');
    assert.throws(
      () => resumed.decide(pending.id, 'retry', 'not on original branch'),
      /Unsafe retry/u,
    );
    assert.equal(deliveries, 0);
    f.manager.branch(leaf);
    f.manager.appendCustomEntry('normal growth', {});
    assert.ok(resumed.decide(pending.id, 'retry', 'confirmed original branch'));
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(deliveries, 1);
  } finally {
    await resumed.close();
  }
});
