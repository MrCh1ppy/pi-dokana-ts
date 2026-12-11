import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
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
import type { TestContext } from 'node:test';
import { MessageChannel } from 'node:worker_threads';
import { messageId, sessionId } from '../dist/core/engine.js';
import type { Delivery, SessionId } from '../dist/core/engine.js';
import { agentMessage } from '../dist/core/mail.js';
import { RpcError, RpcPeer } from '../dist/core/rpc.js';
import type { Change, Identity } from '../dist/core/store.js';
import type { Point } from '../dist/core/wire.js';
import { Journal } from '../dist/sqlite/journal.js';
import { startStorage, Storage, StorageClient } from '../dist/storage/client.js';

function journalPath(identity: Identity) {
  const key = createHash('sha256')
    .update(JSON.stringify([identity.workspace, identity.root, identity.file, identity.branch]))
    .digest('hex');
  return join(identity.workspace, `${key}.sqlite`);
}

function setup(t: TestContext) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), 'dokana-storage-')));
  t.after(() => {
    rmSync(workspace, { recursive: true, force: true });
  });
  const root = history(workspace, 'root');
  const identity: Identity = {
    workspace,
    root: root.point.pi,
    file: root.point.file,
    branch: null,
  };
  const lock = { workspace, state: workspace, file: identity.file };
  const changes: Change[] = [],
    faults: Error[] = [],
    timings: string[] = [];
  function worker() {
    const storage = new Storage(
      randomUUID(),
      (e) => changes.push(e),
      (e) => faults.push(e),
      (name) => timings.push(name),
    );
    t.after(() => storage.close());
    return storage;
  }
  async function open() {
    const storage = worker();
    await storage.lock(lock);
    await storage.init(identity, root.point);
    const resume = await storage.recover(root.point);
    return { storage, resume };
  }
  return { changes, faults, timings, root, worker, open, identity, lock, workspace };
}

function history(workspace: string, label: string) {
  const file = join(workspace, `${label}.jsonl`),
    pi = sessionId(randomUUID());
  let leaf: string | null = null;
  const timestamp = '2026-12-10T00:00:00.000Z';
  const header = `${JSON.stringify({ type: 'session', cwd: workspace, id: pi, version: 3, timestamp })}\n`;
  writeFileSync(file, header, { flag: 'wx' });
  let prefix = Buffer.byteLength(header);
  return {
    get point(): Point {
      return { workspace, file, pi, leaf, prefix };
    },
    append(type: string, fields = {}, parentId = leaf) {
      const id = randomUUID();
      const text = `${JSON.stringify({ type, id, parentId, timestamp, ...fields })}\n`;
      appendFileSync(file, text);
      prefix += Buffer.byteLength(text);
      return (leaf = id);
    },
    mail(m: Delivery) {
      return this.append('custom_message', agentMessage(m));
    },
  };
}

const denied = (pattern: RegExp) => (e: unknown) =>
  e instanceof RpcError && e.outcome === 'not-applied' && pattern.test(e.message);

async function candidate(storage: Storage, id: SessionId) {
  const next = await storage.next(id);
  assert.ok(next);
  return next;
}

await test('worker fences lock, proves init, and does not publish a rolled-back spawn', async (t) => {
  const { worker, lock, root, identity, changes, faults } = setup(t);
  const first = worker(),
    second = worker();
  await assert.rejects(first.snapshot(), denied(/not ready/u));
  await first.lock(lock);
  await assert.rejects(second.lock(lock), denied(/locked/u));
  await assert.rejects(
    first.init({ ...identity, branch: 'absent' }, root.point),
    denied(/Saved branch|Initial branch/u),
  );
  const point = root.point;
  assert.ok(point.prefix);
  await assert.rejects(
    first.init(identity, { ...point, prefix: point.prefix - 1 }),
    denied(/Incomplete/u),
  );
  await first.init(identity, root.point);
  await first.recover(root.point);
  await assert.rejects(
    first.spawn(identity.root, 'worker', 'payload', messageId('missing-trigger')),
    denied(/FOREIGN KEY/u),
  );
  assert.deepEqual(changes, []);
  assert.equal((await first.snapshot()).sessions.length, 1);
  await first.close();
  await second.lock(lock);
  await second.init(identity, root.point);
  assert.deepEqual(await second.recover(root.point), []);
  assert.deepEqual(faults, []);
});

await test('sibling Storage keeps the Journal and writer fence open until supervised finalize', async (t) => {
  const { worker, lock, root, identity, faults } = setup(t);
  const contender = worker();
  const epoch = randomUUID();
  const host = startStorage(epoch, (error) => faults.push(error));
  const port = structuredClone(host.businessPort, { transfer: [host.businessPort] });
  const business = new RpcPeer(port, epoch, {});
  function readJournal() {
    // The Journal holds an exclusive SQLite lock on its own file, distinct from the writer fence.
    using db = new DatabaseSync(journalPath(identity), { readOnly: true });
    return db.prepare('SELECT id FROM sessions').get()?.['id'];
  }
  let ticket: string | undefined;
  let finalized = false;
  try {
    await host.ready;
    await business.call('lock', [lock]);
    await business.call('init', [identity, root.point]);
    await business.call('recover', [root.point]);
    await assert.rejects(host.finalize('not-prepared'), {
      code: 'FINALIZE',
      outcome: 'not-applied',
    });
    await assert.rejects(business.call('close', []), { code: 'PROTOCOL' });
    await assert.rejects(contender.lock(lock), denied(/locked/u));
    ticket = await business.call<string>('prepareRelease', []);
    await assert.rejects(business.call('prepareRelease', []), { code: 'RELEASE' });
    await assert.rejects(business.call('snapshot', []), { code: 'STORAGE_FENCED' });
    await assert.rejects(business.call('spawn', [identity.root]), { code: 'STORAGE_FENCED' });
    await assert.rejects(business.call('finalize', [ticket]), { code: 'PROTOCOL' });
    await host.fence();
    await assert.rejects(host.finalize(`${ticket}-wrong`), { code: 'FINALIZE' });
    assert.throws(readJournal, /database is locked/u);
    await assert.rejects(contender.lock(lock), denied(/locked/u));
    await host.finalize(ticket);
    finalized = true;
    await assert.rejects(host.finalize(ticket), { code: 'FINALIZE' });
    assert.equal(readJournal(), identity.root);
    await contender.lock(lock);
    await contender.init(identity, root.point);
    assert.deepEqual(await contender.recover(root.point), []);
    assert.deepEqual(faults, []);
  } finally {
    if (!finalized) await host.finalize(ticket ?? (await business.call('prepareRelease', [])));
    business.close();
    port.close();
  }
});

await test('sibling Storage reports an unknown journal fault and allows only supervised release', async (t) => {
  const { open, root, identity, lock, worker } = setup(t);
  await (await open()).storage.close();
  {
    using db = new DatabaseSync(journalPath(identity));
    db.exec(`CREATE TRIGGER fail_spawn BEFORE INSERT ON sessions
      WHEN NEW.profile='fault' BEGIN SELECT RAISE(ROLLBACK, 'synthetic rollback'); END;`);
  }
  const epoch = randomUUID();
  const fault = Promise.withResolvers<Error>();
  const host = startStorage(epoch, fault.resolve);
  const businessFaults: Error[] = [];
  const client = new StorageClient(
    host.businessPort,
    epoch,
    () => undefined,
    (error) => {
      businessFaults.push(error);
    },
  );
  const contender = worker();
  try {
    await host.ready;
    await client.lock(lock);
    await client.init(identity, root.point);
    await client.recover(root.point);
    await Promise.all([
      assert.rejects(client.spawn(identity.root, 'fault'), { outcome: 'unknown' }),
      assert.rejects(client.spawn(identity.root, 'queued'), { code: 'STORAGE_FAULTED' }),
    ]);
    assert.match((await fault.promise).message, /rollback/iu);
    await assert.rejects(client.snapshot(), { code: 'STORAGE_FAULTED' });
    await assert.rejects(contender.lock(lock), denied(/locked/u));
  } finally {
    await host.finalize(await client.prepareRelease());
    host.businessPort.close();
  }
  assert.deepEqual(businessFaults, []);
  await contender.lock(lock);
});

await test('the business client never retries an unknown prepareRelease acknowledgement', async () => {
  const { port1, port2 } = new MessageChannel();
  const epoch = randomUUID();
  let requests = 0;
  const peer = new RpcPeer(port2, epoch, {
    request(op) {
      assert.equal(op, 'prepareRelease');
      requests++;
      throw new RpcError('Unconfirmed prepare', 'unknown', 'LOST_ACK');
    },
  });
  const client = new StorageClient(
    port1,
    epoch,
    () => undefined,
    () => undefined,
  );
  try {
    const first = client.prepareRelease();
    await assert.rejects(first, { outcome: 'unknown', code: 'LOST_ACK' });
    assert.equal(client.prepareRelease(), first);
    assert.equal(requests, 1);
  } finally {
    peer.close();
    port1.close();
    port2.close();
  }
});

await test('NEW acceptance survives early verified bind; settlement commits exactly one result', async (t) => {
  const { open, root, workspace, changes, timings } = setup(t);
  const { storage } = await open();
  const id = await storage.spawn(root.point.pi, 'worker', 'first');
  const second = await storage.send(root.point.pi, id, '第二封');
  const next = await candidate(storage, id);
  assert.equal(next.actor.unboundNew, true);
  assert.equal(next.message.acceptedNew, true);
  assert.equal(next.message.acceptedLeaf, null);
  const child = history(workspace, 'child');
  child.append('model_change');
  await assert.rejects(
    storage.bind(id, { ...child.point, prefix: null }),
    denied(/not confirmed/u),
  );
  await storage.bind(id, child.point);
  assert.equal((await candidate(storage, id)).actor.unboundNew, undefined);
  await assert.rejects(storage.attempt(second, child.point), denied(/not next/u));
  const m1 = await storage.attempt(next.message.id, child.point);
  assert.equal(await storage.observe(id, { ...m1, text: 'forged' }), false);
  assert.equal(await storage.observe(id, { id: m1.id, to: m1.to } as Delivery), false);
  assert.equal(await storage.observe(id, m1), true);
  child.mail(m1);
  const m2 = await storage.attempt(second, child.point);
  assert.equal(await storage.observe(id, m2), true);
  child.mail(m2);
  const savedLeaf = child.append('message');
  const at = child.point;
  // Later bytes are deliberately invalid. They were not part of the writer's
  // settlement point and must not affect the evidence in its complete prefix.
  appendFileSync(child.point.file, '{"incomplete"');
  const policy = {
    mode: 'result',
    outcome: 'success',
    target: root.point.pi,
    body: 'final',
  } as const;
  assert.equal(await storage.settle(id, at, [m1.id, m2.id], policy, root.point), root.point.pi);
  assert.equal(await storage.settle(id, at, [m1.id, m2.id], policy, root.point), undefined);
  const { messages, sessions } = await storage.snapshot();
  const result = messages[2];
  assert.ok(result);
  assert.deepEqual(
    messages.map((m) => m.state),
    ['done', 'done', 'pending'],
  );
  assert.equal(sessions.find((a) => a.id === id)?.cursor, savedLeaf);
  assert.equal(result.trigger, m1.id);
  assert.equal(result.acceptedLeaf, ''); // Verified header-only root: not NEW acceptance.
  assert.equal(result.acceptedNew, undefined);
  assert.equal(messages[0]?.resultId, result.id);
  assert.equal(messages[1]?.resultId, result.id);
  assert.deepEqual(
    changes.slice(-3).map((c) => c.state),
    ['done', 'done', 'pending'],
  );
  assert.ok(timings.includes('storage.history.settle'));
});

await test('context policy ACKs only explicit proven observed IDs, even on cancellation', async (t) => {
  const { open, root } = setup(t);
  const { storage } = await open();
  const id = await storage.spawn(root.point.pi, 'worker');
  const mk = async (text: string) => {
    const messageId = await storage.send(id, root.point.pi, text, undefined, root.point);
    const m = await storage.attempt(messageId, root.point);
    assert.equal(await storage.observe(root.point.pi, m), true);
    return m;
  };
  const m1 = await mk('first'),
    m2 = await mk('second'),
    m3 = await mk('third');
  root.mail(m1);
  root.mail(m2);
  const old = root.point;
  root.mail(m3);
  await storage.settle(root.point.pi, old, [m1.id, m3.id], {
    mode: 'context',
    outcome: 'cancelled',
  });
  const { messages, sessions } = await storage.snapshot();
  assert.deepEqual(
    messages.map((m) => m.state),
    ['done', 'context', 'needs_review'],
  );
  assert.match(messages[2]?.reason ?? '', /not in history/u);
  assert.equal(sessions[0]?.cursor, old.leaf);
});

await test('root retry needs its idle fence and the original acceptance branch', async (t) => {
  const { open, root } = setup(t);
  const { storage } = await open();
  const actor = await storage.spawn(root.point.pi, 'worker');
  root.append('message');
  const id = await storage.send(actor, root.point.pi, 'reply', undefined, root.point);
  await storage.attempt(id, root.point);
  await storage.interrupt(root.point.pi, 'Restart required', root.point);
  await assert.rejects(
    storage.decide(id, 'retry', 'reviewed', { busy: false, rootIdle: false }, root.point),
    denied(/idle fence/u),
  );
  root.append('message', {}, null);
  await assert.rejects(
    storage.decide(id, 'retry', 'reviewed', { busy: false, rootIdle: true }, root.point),
    denied(/accepted\/attempt branch/u),
  );
  assert.equal(
    (await storage.decide(id, 'abandon', 'reviewed', { busy: false, rootIdle: true }, root.point))
      .replacement,
    undefined,
  );
  assert.equal((await storage.snapshot()).messages[0]?.state, 'abandoned');
});

await test('recovery reviews attempts with missing history; only explicit retry creates a fresh ID', async (t) => {
  const { open, root, workspace } = setup(t);
  const first = (await open()).storage;
  const id = await first.spawn(root.point.pi, 'worker', 'possible external effect');
  const m = (await candidate(first, id)).message;
  const child = history(workspace, 'lost');
  await first.attempt(m.id, child.point);
  const oldAccepted = await first.send(
    root.point.pi,
    id,
    'waits behind review',
    undefined,
    child.point,
  );
  await first.close();
  rmSync(child.point.file);
  const { storage, resume } = await open();
  assert.deepEqual(resume, []);
  assert.equal(await storage.next(id), undefined);
  const state = (await storage.snapshot()).messages[0];
  assert.equal(state?.state, 'needs_review');
  assert.match(state.reason ?? '', /no JSONL.*completion unknown/u);
  const decision = await storage.decide(m.id, 'retry', 'external effects reviewed', {
    busy: false,
    rootIdle: false,
  });
  const snapshot = await storage.snapshot();
  assert.ok(decision.replacement && decision.replacement !== m.id);
  assert.equal(snapshot.messages[0]?.state, 'abandoned');
  assert.equal(snapshot.messages[2]?.retryOf, m.id);
  assert.equal(snapshot.messages[2].acceptedNew, true);
  assert.equal(snapshot.sessions.find((a) => a.id === id)?.unboundNew, true);
  await storage.close();
  const reopened = (await open()).storage;
  const fresh = history(workspace, 'replacement');
  await assert.rejects(
    reopened.attempt(oldAccepted, fresh.point),
    denied(/Accepted history identity changed/u),
  );
  await reopened.interrupt(id, 'old acceptance rejected', fresh.point, oldAccepted);
  await reopened.decide(oldAccepted, 'abandon', 'different physical history', {
    busy: false,
    rootIdle: false,
  });
  assert.equal((await candidate(reopened, id)).message.id, decision.replacement);
  assert.equal(
    (await reopened.attempt(decision.replacement, fresh.point)).id,
    decision.replacement,
  );
});

await test('v3 pending null does not acquire NEW authority during v4 migration or later reopen', async (t) => {
  const { open, root, identity } = setup(t);
  const path = journalPath(identity);
  const legacy = new Journal(
    path,
    identity,
    () => null,
    () => undefined,
  );
  const child = sessionId('legacy-child');
  legacy.tx(() => {
    legacy.create(child, root.point.pi, 'worker', null);
    legacy.insert(root.point.pi, child, 'legacy payload', 'send', null);
  });
  legacy.close();
  const first = await open();
  assert.deepEqual(first.resume, []);
  assert.equal(await first.storage.next(child), undefined);
  const { messages, sessions } = await first.storage.snapshot();
  assert.equal(messages[0]?.state, 'needs_review');
  assert.equal(messages[0].acceptedNew, undefined);
  await assert.rejects(
    first.storage.decide(messages[0].id, 'retry', 'operator review', {
      busy: false,
      rootIdle: false,
    }),
    denied(/legacy child.*no verified historical attempt/u),
  );
  assert.equal((await first.storage.snapshot()).messages.length, 1);
  assert.equal(sessions.find((a) => a.id === child)?.unboundNew, undefined);
  await first.storage.close();
  using db = new DatabaseSync(path);
  assert.equal(db.prepare('PRAGMA user_version').get()?.['user_version'], 4);
  assert.throws(
    () =>
      new Journal(
        path,
        identity,
        () => null,
        () => undefined,
      ),
    /Unsupported/u,
  );
  const second = await open();
  assert.deepEqual(second.resume, []);
  assert.equal((await second.storage.snapshot()).messages[0]?.state, 'needs_review');
});

await test('malformed Point cannot promote a later EOF entry into live settlement evidence', async (t) => {
  const { open, root } = setup(t);
  const { storage } = await open();
  const child = await storage.spawn(root.point.pi, 'worker');
  for (const key of ['prefix', 'leaf'] as const) {
    const id = await storage.send(
      child,
      root.point.pi,
      `reported without ${key}`,
      undefined,
      root.point,
    );
    const m = await storage.attempt(id, root.point);
    await storage.observe(root.point.pi, m);
    root.mail(m);
    const malformed = Object.fromEntries(
      Object.entries(root.point).filter(([field]) => field !== key),
    );
    await storage.settle(root.point.pi, malformed as unknown as Point, [id], {
      mode: 'context',
      outcome: 'success',
    });
    const row = (await storage.snapshot()).messages.find((message) => message.id === id);
    assert.equal(row?.state, 'needs_review');
    assert.match(row.reason ?? '', new RegExp(`Invalid Pi history ${key}`, 'u'));
    await storage.decide(
      id,
      'abandon',
      'confirm invalid proof',
      { busy: false, rootIdle: true },
      root.point,
    );
  }
});

await test('an uncertain transaction fences a queued mutation before RPC acknowledgement and still allows close', async (t) => {
  const { open, root, identity, lock, worker, changes } = setup(t);
  await (await open()).storage.close();
  {
    using db = new DatabaseSync(journalPath(identity));
    // SQLite self-rolls back before Journal can confirm ROLLBACK. Regardless
    // of the actual result, that command must be reported unknown, not retried.
    db.exec(`CREATE TRIGGER fault_spawn BEFORE INSERT ON sessions
      WHEN NEW.profile='fault' BEGIN SELECT RAISE(ROLLBACK, 'synthetic rollback'); END;`);
  }
  const { storage } = await open();
  const uncertain = storage.spawn(root.point.pi, 'fault');
  const queued = storage.spawn(root.point.pi, 'queued');
  await Promise.all([
    assert.rejects(uncertain, { outcome: 'unknown', code: 'STORAGE_UNCERTAIN' }),
    assert.rejects(queued, { outcome: 'not-applied', code: 'STORAGE_FAULTED' }),
  ]);
  assert.deepEqual(changes, []);
  const contender = worker();
  await assert.rejects(contender.lock(lock), denied(/locked/u));
  await storage.close();
  await contender.lock(lock);
  await contender.init(identity, root.point);
  await contender.recover(root.point);
  const snapshot = await contender.snapshot();
  assert.equal(snapshot.sessions.length, 1);
  assert.equal(snapshot.messages.length, 0);
});

await test('legacy child with an actual initial attempt can only retry on a linear surviving branch', async (t) => {
  const { open, root, workspace, identity } = setup(t);
  const legacy = new Journal(
    journalPath(identity),
    identity,
    () => null,
    () => undefined,
  );
  const forked = history(workspace, 'forked'),
    linear = history(workspace, 'linear');
  function legacyAttempt(h: typeof forked) {
    const id = sessionId(randomUUID());
    return legacy.tx(() => {
      legacy.create(id, root.point.pi, 'worker', null);
      legacy.saveHistory(id, h.point);
      const m = legacy.letter(legacy.insert(root.point.pi, id, 'legacy attempt', 'send', null));
      assert.ok(m);
      legacy.attempt(m, h.point);
      return m.id;
    });
  }
  const unsafe = legacyAttempt(forked),
    safe = legacyAttempt(linear);
  forked.append('message');
  forked.append('message', {}, null);
  linear.append('message');
  legacy.close();
  const { storage } = await open();
  const fence = { busy: false, rootIdle: false };
  await assert.rejects(
    storage.decide(unsafe, 'retry', 'examined effect history', fence),
    denied(/unproven initial branch/u),
  );
  const retry = await storage.decide(safe, 'retry', 'examined effect history', fence);
  const replacement = (await storage.snapshot()).messages.find((m) => m.id === retry.replacement);
  assert.ok(replacement);
  assert.equal(replacement.acceptedPi, linear.point.pi);
  assert.equal(replacement.acceptedNew, undefined);
});

await test('S1: failed retry replacement restores the original review and physical binding without emitting Change', async (t) => {
  const { open, root, workspace, identity, changes, faults } = setup(t);
  const first = (await open()).storage;
  const actor = await first.spawn(root.point.pi, 'worker', 'may have affected the outside world');
  const { message } = await candidate(first, actor);
  const h = history(workspace, 'lost-before-retry');
  await first.attempt(message.id, h.point);
  await first.close();
  rmSync(h.point.file);
  {
    using db = new DatabaseSync(journalPath(identity));
    // At INSERT the old letter has already been abandoned and the actor's
    // binding reset inside this transaction. Both must roll back with INSERT.
    db.exec(`CREATE TRIGGER fail_retry_replacement BEFORE INSERT ON messages
      WHEN NEW.retryOf IS NOT NULL BEGIN SELECT RAISE(ABORT, 'synthetic replacement insert failure'); END;`);
  }
  const { storage } = await open();
  const before = await storage.snapshot();
  assert.equal(before.messages[0]?.state, 'needs_review');
  assert.equal(before.sessions.find((row) => row.id === actor)?.history, h.point.file);
  const n = changes.length;
  await assert.rejects(
    storage.decide(message.id, 'retry', 'reviewed outside effects', {
      busy: false,
      rootIdle: false,
    }),
    denied(/synthetic replacement insert failure/u),
  );
  assert.deepEqual(await storage.snapshot(), before);
  assert.deepEqual(changes.slice(n), []);
  assert.deepEqual(faults, []);
  await storage.close();
  assert.deepEqual(await (await open()).storage.snapshot(), before);
});

await test('S2: concurrent sends from two direct children persist a single recipient order across restart', async (t) => {
  const { open, root, changes } = setup(t);
  const first = (await open()).storage;
  const to = root.point.pi;
  const a = await first.spawn(to, 'worker'),
    b = await first.spawn(to, 'worker');
  const n = changes.length;
  const accepted = await Promise.all([
    first.send(a, to, 'first sender', undefined, root.point),
    first.send(b, to, 'second sender', undefined, root.point),
  ]);
  // Siblings can both send to their common parent, but not to each other.
  await assert.rejects(
    first.send(a, b, 'unauthorized sibling edge'),
    denied(/not a live parent or direct child/iu),
  );
  const before = (await first.snapshot()).messages;
  assert.deepEqual(
    before.map((m) => m.id),
    accepted,
  );
  assert.deepEqual(
    before.map((m) => m.from),
    [a, b],
  );
  assert.ok(before[0] && before[1] && before[0].seq < before[1].seq);
  assert.deepEqual(
    changes
      .slice(n)
      .map((event) => (event.type === 'message' ? [event.messageId, event.state] : event)),
    accepted.map((id) => [id, 'pending']),
  );
  await first.close();
  const { storage, resume } = await open();
  assert.deepEqual(resume, [to]);
  for (const id of accepted) {
    assert.equal((await candidate(storage, to)).message.id, id);
    const delivered = await storage.attempt(id, root.point);
    assert.equal(await storage.observe(to, delivered), true);
    root.mail(delivered);
  }
  assert.equal(await storage.next(to), undefined);
  await storage.settle(to, root.point, accepted, { mode: 'context', outcome: 'success' });
  const after = (await storage.snapshot()).messages;
  assert.deepEqual(
    after.map((m) => [m.id, m.seq, m.state]),
    before.map((m) => [m.id, m.seq, 'done']),
  );
});

for (const [mode, reason] of [
  ['duplicate', /conflicting message ID/u],
  ['wrong branch', /message on another branch/u],
  ['wrong identity', /Pi history identity mismatch/u],
] as const) {
  await test(`E5: complete prefix cannot prove mail with ${mode}`, async (t) => {
    const { open, root, changes, faults } = setup(t);
    root.append('message');
    const { storage } = await open();
    const at = root.point,
      id = at.pi;
    const child = await storage.spawn(id, 'worker');
    const pending = await storage.send(child, id, 'context to verify', undefined, at);
    const delivered = await storage.attempt(pending, at);
    assert.equal(await storage.observe(id, delivered), true);
    root.mail(delivered);
    if (mode === 'duplicate') root.mail(delivered);
    if (mode === 'wrong branch') root.append('message', {}, at.leaf);
    if (mode === 'wrong identity') {
      // Leave the point's expected identity and matching envelope unchanged,
      // but replace just the header's Pi UUID (same byte length).
      const before = readFileSync(at.file, 'utf8');
      writeFileSync(at.file, before.replace(at.pi, randomUUID()));
    }
    const n = changes.length;
    await storage.settle(id, root.point, [pending], { mode: 'context', outcome: 'success' });
    const { messages, sessions } = await storage.snapshot();
    assert.equal(messages.length, 1);
    assert.equal(messages[0]?.state, 'needs_review');
    assert.match(messages[0].reason ?? '', reason);
    assert.equal(sessions.find((a) => a.id === id)?.cursor, null);
    assert.deepEqual(changes.slice(n), [
      { type: 'message', sessionId: id, messageId: pending, state: 'needs_review' },
    ]);
    assert.deepEqual(faults, []);
  });
}
