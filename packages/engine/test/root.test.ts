import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type Mock } from 'node:test';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  agentMessage,
  messageId,
  openEngine,
  piDriver,
  readDelivery,
  sessionId,
  type Delivery,
  type SessionId,
} from './legacy/index.js';
import { startEngine } from './legacy/durable.js';
import { createHistoryReader } from '../dist/pi/history.js';
import { Journal } from '../dist/sqlite/journal.js';
import { localModel } from './model.js';

await test('root ACKs proven mail after a provider error and can receive later mail', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'host-'));
  const fault = Promise.withResolvers<never>(),
    submitted = Promise.withResolvers<undefined>(),
    laterSettled = Promise.withResolvers<undefined>();
  let rootTurns = 0;
  const model = await localModel(
    cwd,
    (p) => {
      if (JSON.stringify(p.messages[0]).includes('Your address is')) return 'child answer';
      rootTurns++;
      if (rootTurns === 2) {
        assert.match(JSON.stringify(p.messages.at(-1)), /child answer/u);
        return { modelNotFound: true };
      }
      return 'host answer';
    },
    fault.reject,
  );
  t.after(() => {
    model.close();
  });
  const manager = SessionManager.create(cwd, cwd),
    settingsManager = SettingsManager.inMemory({ steeringMode: 'all' });
  let api: ExtensionAPI | undefined,
    stopReason: string | undefined,
    settlements = 0;
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        api = pi;
        pi.on('message_start', (e) => {
          if (e.message.role === 'custom' && e.message.customType === 'dokana') {
            const m = readDelivery(e.message);
            assert.ok(m);
            engine.rootObserved(m);
          }
        });
        pi.on('message_end', (e) => {
          if (e.message.role === 'assistant') stopReason = e.message.stopReason;
        });
        pi.on('agent_settled', async () => {
          settlements++;
          if (settlements === 1) {
            await engine.controls.send(child, 'reply during settlement');
            await submitted.promise;
            assert.equal(engine.snapshot().messages.at(-1)?.state, 'attempted');
          }
          engine.rootSettled();
          if (settlements === 3) laterSettled.resolve(undefined);
        });
      },
    ],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    sessionManager: manager,
    settingsManager,
    resourceLoader: loader,
    tools: [],
    ...model,
  });
  t.after(() => {
    session.dispose();
  });
  await session.bindExtensions({
    onError: (e) => {
      fault.reject(new Error(e.error));
    },
  });
  assert.ok(api);
  const file = manager.getSessionFile();
  assert.ok(file);
  const pi = sessionId(manager.getSessionId());
  const engine = openEngine({
    database: join(cwd, 'db'),
    identity: { workspace: cwd, root: pi, file, branch: null },
    current: () => ({ file, pi, workspace: cwd, leaf: manager.getLeafId(), idle: session.isIdle }),
    open: piDriver({ cwd, agentDir: cwd, sessionDir: cwd, ...model }),
    receive(m) {
      assert.ok(api);
      api.sendMessage(agentMessage(m), { triggerTurn: true, deliverAs: 'steer' });
      submitted.resolve(undefined);
    },
    onError: fault.reject,
  });
  t.after(async () => {
    await engine.close();
  });
  const child: SessionId = engine.controls.spawn();
  await Promise.race([session.prompt('start'), fault.promise]);
  await session.waitForIdle();
  assert.equal(rootTurns, 2);
  assert.equal(settlements, 2);
  assert.equal(stopReason, 'error');
  const afterError = engine.snapshot();
  assert.deepEqual(
    afterError.messages.map((m) => m.state),
    ['done', 'done'],
  );
  assert.equal(afterError.sessions.find((a) => a.id === pi)?.cursor, manager.getLeafId());
  assert.ok(manager.getLeafId());

  await engine.controls.send(child, 'reply after provider error');
  await Promise.race([laterSettled.promise, fault.promise]);
  assert.equal(rootTurns, 3);
  assert.equal(stopReason, 'stop');
  const afterLaterMail = engine.snapshot();
  assert.deepEqual(
    afterLaterMail.messages.map((m) => [m.kind, m.state]),
    [
      ['send', 'done'],
      ['result', 'done'],
      ['send', 'done'],
      ['result', 'done'],
    ],
  );
  assert.ok(afterLaterMail.messages.every((m) => m.from !== pi || m.kind !== 'result'));
});

await test('root settlement parses history once and only ACKs proven context', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'root-proof-'));
  const file = join(cwd, 'root.jsonl');
  writeFileSync(file, '');
  const manager = SessionManager.open(file, cwd, cwd);
  const branch = manager.appendCustomEntry('anchor', {});
  const pi = sessionId(manager.getSessionId());
  const delivered = Promise.withResolvers<undefined>();
  const mail: Delivery[] = [];
  const historyError = new Error('test history read failed');
  let reads = 0,
    failRead = false;
  const readHistory = createHistoryReader();
  const engine = startEngine(
    {
      identity: { workspace: cwd, root: pi, file, branch },
      current: () => ({ file, pi, workspace: cwd, leaf: manager.getLeafId() }),
      open(actor, controls) {
        const history = join(cwd, actor.id);
        return Promise.resolve({
          history,
          position: () => ({ file: history, pi: actor.id, workspace: cwd, leaf: null }),
          idle: () => false,
          async submit() {
            for (const text of ['proven', 'unproven', 'unobserved', 'no ACK']) {
              await controls.send(pi, text);
            }
          },
          close: () => Promise.resolve(),
        });
      },
      receive(m) {
        mail.push(m);
        if (mail.length === 4) delivered.resolve(undefined);
      },
      onError: delivered.reject,
    },
    (path) => {
      reads++;
      if (failRead) throw historyError;
      return readHistory(path);
    },
    (scope, leaf, publish) => new Journal(join(cwd, 'db'), scope, leaf, publish),
  );
  t.after(() => engine.close());
  await engine.controls.send(engine.controls.spawn(), 'send to root');
  await delivered.promise;
  const [proven, unproven, unobserved, noAck] = mail;
  assert.ok(proven && unproven && unobserved && noAck);
  for (const m of [proven, unobserved]) {
    const message = agentMessage(m);
    manager.appendCustomMessageEntry('dokana', message.content, true, message.details);
  }
  engine.rootObserved(proven);
  engine.rootObserved(unproven);

  const rootState = () => {
    const { sessions, messages } = engine.snapshot();
    return {
      cursor: sessions.find((a) => a.id === pi)?.cursor,
      rows: messages.filter((m) => m.to === pi).map((m) => [m.state, m.reason]),
    };
  };
  const before = rootState();
  reads = 0;
  failRead = true;
  assert.throws(
    () => {
      engine.rootSettled();
    },
    (error) => error === historyError,
  );
  assert.equal(reads, 1);
  failRead = false;
  assert.deepEqual(rootState(), before);

  reads = 0;
  engine.rootSettled();
  assert.equal(reads, 1);
  const cursor = manager.getLeafId();
  assert.ok(cursor);
  assert.deepEqual(rootState(), {
    cursor,
    rows: [
      ['done', null],
      ['needs_review', 'Unproven root settlement; not in history'],
      ['attempted', null],
      ['attempted', null],
    ],
  });

  manager.appendCustomEntry('later', {});
  assert.notEqual(manager.getLeafId(), cursor);
  engine.rootObserved(noAck);
  reads = 0;
  engine.rootSettled();
  assert.equal(reads, 1);
  const last = rootState();
  assert.equal(last.cursor, cursor);
  assert.deepEqual(last.rows.at(-1), ['needs_review', 'Unproven root settlement; not in history']);
});

await test('child settlement and startup recovery parse once per history in their batch', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'history-batch-'));
  const file = join(cwd, 'root.jsonl');
  writeFileSync(file, '');
  const root = SessionManager.open(file, cwd, cwd);
  const pi = sessionId(root.getSessionId());
  const branch = root.appendCustomEntry('anchor', {});
  const submitted = Promise.withResolvers<undefined>();
  const reads: string[] = [];
  let admitted = 0;
  let settleChild: (() => void) | undefined;
  const readHistory = createHistoryReader();
  const open = () =>
    startEngine(
      {
        identity: { workspace: cwd, root: pi, file, branch },
        current: () => ({ workspace: cwd, file, pi, leaf: root.getLeafId() }),
        open(actor, _controls, events) {
          const childFile = join(cwd, actor.id);
          writeFileSync(childFile, '');
          const manager = SessionManager.open(childFile, cwd, cwd);
          const childPi = sessionId(manager.getSessionId());
          settleChild = () => {
            events.settled(undefined);
          };
          return Promise.resolve({
            history: childFile,
            position: () => ({
              workspace: cwd,
              file: childFile,
              pi: childPi,
              leaf: manager.getLeafId(),
            }),
            idle: () => false,
            submit(m) {
              const envelope = agentMessage(m);
              manager.appendCustomMessageEntry('dokana', envelope.content, true, envelope.details);
              events.observed(m.id);
              if (++admitted === 2) submitted.resolve(undefined);
              return Promise.resolve();
            },
            close: () => Promise.resolve(),
          });
        },
        receive: () => assert.fail('unexpected root delivery'),
        onError: (error) => {
          submitted.reject(error);
        },
      },
      (path) => {
        reads.push(path);
        return readHistory(path);
      },
      (scope, leaf, publish) => new Journal(join(cwd, 'db'), scope, leaf, publish),
    );

  const first = open();
  t.after(() => first.close());
  const child = first.controls.spawn(undefined, 'one');
  await first.controls.send(child, 'two');
  await submitted.promise;
  assert.ok(settleChild);
  const childFile = join(cwd, child);
  reads.length = 0;
  settleChild();
  assert.deepEqual(reads, [file, childFile]);
  assert.deepEqual(
    first.snapshot().messages.map((m) => m.reason),
    ['No successful settlement', 'No successful settlement'],
  );
  await first.close();

  // Seed an interruption with two attempted rows sharing the child file and two root rows.
  const journal = new Journal(
    join(cwd, 'db'),
    { workspace: cwd, root: pi, file, branch },
    () => branch,
    () => {
      // Seeding the closed engine's journal needs no change listener.
    },
  );
  try {
    for (const to of [child, child, pi, pi]) {
      const from = to === pi ? child : pi;
      const id = journal.insert(from, to, 'interrupted', 'send', null);
      const row = journal.inbox(to).find((m) => m.id === id);
      const actor = journal.actor(to);
      assert.ok(row && actor?.history && actor.pi);
      journal.attempt(row, { file: actor.history, pi: actor.pi, leaf: actor.cursor });
    }
  } finally {
    journal.close();
  }
  reads.length = 0;
  const resumed = open();
  t.after(() => resumed.close());
  assert.deepEqual(reads, [file, childFile]);
  assert.deepEqual(
    resumed
      .snapshot()
      .messages.slice(-4)
      .map((m) => [m.state, m.reason]),
    Array.from({ length: 4 }, () => [
      'needs_review',
      'Interrupted; not in history; completion unknown',
    ]),
  );
});

for (const malformed of [true, false]) {
  await test(`drain reads rejected preflight history once (${malformed ? 'malformed' : 'already present'})`, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'history-rejected-'));
    const file = join(cwd, 'root.jsonl');
    const childFile = join(cwd, 'child.jsonl');
    const pi = sessionId('root');
    const child = sessionId('child');
    const identity = { workspace: cwd, root: pi, file, branch: null };
    const database = join(cwd, 'db');
    const journal = new Journal(
      database,
      identity,
      () => null,
      () => {
        // Fixture writes precede engine startup.
      },
    );
    try {
      journal.create(child, pi, null, null);
      journal.saveHistory(child, { file: childFile, pi: child, leaf: null });
      const id = journal.insert(pi, child, 'pending', 'send', null);
      const entry = {
        id: 'existing',
        parentId: null,
        type: 'custom_message',
        ...agentMessage({ id, from: pi, to: child, text: 'pending' }),
      };
      writeFileSync(
        childFile,
        `${JSON.stringify({ type: 'session', version: 3, id: child, cwd })}\n${malformed ? '{bad' : JSON.stringify(entry)}\n`,
      );
    } finally {
      journal.close();
    }

    const reported = Promise.withResolvers<unknown>();
    let childReads = 0;
    const readHistory = createHistoryReader();
    const engine = startEngine(
      {
        identity,
        current: () => ({ file, pi, workspace: cwd, leaf: null }),
        open: () => assert.fail('rejected delivery opened a child'),
        receive: () => assert.fail('unexpected root delivery'),
        onError: reported.resolve,
      },
      (path) => {
        if (path === childFile) childReads++;
        return readHistory(path);
      },
      (scope, leaf, publish) => new Journal(database, scope, leaf, publish),
    );
    t.after(() => engine.close());
    const error = await reported.promise;
    assert.ok(error instanceof Error);
    assert.equal(error.name, malformed ? 'SyntaxError' : 'Error');
    if (!malformed) assert.equal(error.message, 'written to context');
    assert.equal(childReads, 1);
    const row = engine.snapshot().messages[0];
    assert.equal(row?.state, 'needs_review');
    assert.equal(row.reason, `${error.name}: ${error.message}; ${error.message}`);
  });
}

await test('history caches exact bytes across awaits and projects siblings independently', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'history-projection-'));
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
  });
  const file = join(cwd, 'history.jsonl');
  const readHistory = createHistoryReader();
  const pi = sessionId('root');
  const m = {
    id: messageId('mail'),
    to: pi,
    from: sessionId('child'),
    text: 'answer',
  };
  const header = { type: 'session', version: 3, id: pi, cwd };
  const base = { id: 'base', parentId: null, type: 'custom' };
  const envelope = { type: 'custom_message', ...agentMessage(m) };
  const left = { id: 'left', parentId: 'base', ...envelope };
  const right = { id: 'right', parentId: 'base', type: 'custom' };
  const lines = (...entries: object[]) =>
    [header, ...entries].map((e) => JSON.stringify(e)).join('\n') + '\n';
  assert.equal(readHistory(file), undefined);
  const initial = lines(base, left, right);
  writeFileSync(file, initial);
  const parsed = readHistory(file);
  assert.ok(parsed);
  await Promise.resolve();
  const parse = t.mock.method(JSON, 'parse');
  const decode = t.mock.method(Buffer.prototype, 'toString') as Mock<Buffer['toString']>;
  const hit = readHistory(file);
  const decodes = decode.mock.callCount();
  decode.mock.restore();
  const parses = parse.mock.callCount();
  parse.mock.restore();
  assert.equal(hit, parsed);
  assert.equal(decodes, 0);
  assert.equal(parses, 0);
  assert.notEqual(createHistoryReader()(file), parsed);
  const leftTree = parsed.project(pi, cwd, 'left');
  assert.notEqual(hit.project(pi, cwd, 'left').active, leftTree.active);
  assert.equal(parsed.project(pi, cwd, 'left').evidence(m, 'base'), 'written to context');
  assert.equal(parsed.project(pi, cwd, 'left').evidence(m, 'left'), 'message predates attempt');
  assert.equal(parsed.project(pi, cwd, 'right').evidence(m, 'base'), 'message on another branch');
  assert.deepEqual([...parsed.project(pi, cwd, null).active], []);
  assert.equal(parsed.project(pi, cwd).evidence(m, 'left'), 'wrong branch');
  assert.equal(parsed.project(pi, cwd, 'left').linear, false);
  assert.throws(() => parsed.project(sessionId('other'), cwd, 'left'), /identity mismatch/u);
  assert.throws(() => parsed.project(pi, tmpdir(), 'left'), /identity mismatch/u);
  assert.throws(() => parsed.project(pi, cwd, 'missing'), /Invalid history branch/u);

  const replacement = join(cwd, 'replacement');
  writeFileSync(replacement, initial);
  assert.notEqual(readHistory(replacement), parsed);
  const reloaded = readHistory(file);
  assert.notEqual(reloaded, parsed); // Switching files evicts even identical bytes.
  rmSync(file);
  assert.equal(readHistory(file), undefined);
  writeFileSync(file, initial);
  const restored = readHistory(file);
  assert.notEqual(restored, reloaded);
  assert.throws(() => readHistory(cwd), { code: 'EISDIR' });
  assert.notEqual(readHistory(file), restored);

  const duplicate = { ...left, id: 'copy', parentId: 'right' };
  appendFileSync(file, JSON.stringify(duplicate) + '\n');
  assert.equal(
    readHistory(file)?.project(pi, cwd, 'left').evidence(m, 'base'),
    'conflicting message ID',
  );
  assert.equal(
    readHistory(file)?.project(pi, cwd).evidence(m, 'base'),
    'message on another branch',
  );

  const original = lines(base, left, { ...duplicate, customType: 'other1' });
  const rewritten = lines(base, left, { ...duplicate, customType: 'dokana' });
  assert.equal(Buffer.byteLength(original), Buffer.byteLength(rewritten));
  writeFileSync(file, original);
  assert.equal(
    readHistory(file)?.project(pi, cwd, 'left').evidence(m, 'base'),
    'wrong message kind',
  );
  writeFileSync(replacement, rewritten);
  renameSync(replacement, file);
  assert.equal(
    readHistory(file)?.project(pi, cwd, 'left').evidence(m, 'base'),
    'conflicting message ID',
  );

  writeFileSync(file, lines(base, { ...left, content: 'wrong body' }));
  assert.equal(readHistory(file)?.project(pi, cwd).evidence(m, 'base'), 'conflicting message ID');
  appendFileSync(file, '{bad\n');
  assert.throws(() => readHistory(file)?.project(pi, cwd), SyntaxError);
  writeFileSync(file, lines(base, base));
  assert.throws(() => readHistory(file)?.project(pi, cwd), /Duplicate history entry/u);
  writeFileSync(file, lines(base, { ...right, parentId: 'right' }));
  assert.throws(() => readHistory(file)?.project(pi, cwd), /Invalid history branch/u);
  writeFileSync(file, '{bad header\n');
  assert.throws(() => readHistory(file), SyntaxError);
});
