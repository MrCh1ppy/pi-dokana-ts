import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mock } from 'node:test';
import { MessagePort, Worker } from 'node:worker_threads';
import { messageId, type DokanaEvent } from '@dokana/engine';
import { startDokanaHost, type DokanaHostFatal, type DokanaHostOptions } from '@dokana/engine/host';
import { armHostFault } from './failure-worker-preload.js';

const fault = process.argv[2];
const options = JSON.parse(process.argv[3] ?? '') as DokanaHostOptions;
const noop = () => undefined;
const inert = { bind: noop, gate: noop, cleanup: noop };

if (fault === 'review' || fault === 'storage-unknown') {
  await review(fault === 'storage-unknown');
  process.exit(0);
}

async function review(unknown: boolean) {
  const file = options.sessionFile;
  assert.ok(file);
  const header = {
    type: 'session',
    version: 3,
    id: randomUUID(),
    timestamp: new Date().toISOString(),
    cwd: options.workspace,
  };
  writeFileSync(file, `${JSON.stringify(header)}\n`, { flag: 'wx' });
  const seed = startDokanaHost(options, inert);
  const { root, branch } = await seed.ready;
  await seed.close();
  const journal = join(
    options.state,
    `${createHash('sha256')
      .update(JSON.stringify([options.workspace, root, file, branch]))
      .digest('hex')}.sqlite`,
  );
  const retry = messageId(randomUUID());
  const abandon = messageId(randomUUID());
  {
    // Seed two durable in-flight rows while no Host owns the files. Reopen and all
    // review/decision traffic below use the production topology.
    using db = new DatabaseSync(journal);
    const child = randomUUID();
    db.prepare('INSERT INTO sessions(id,parent,stopped) VALUES(?,?,1)').run(child, root);
    const insert =
      db.prepare(`INSERT INTO messages(id,"from","to",text,kind,state,attemptFile,attemptPi,
      acceptedLeaf,acceptedFile,acceptedPi,acceptedPrefix,anchor)
      VALUES(?,?,?,'review probe','send',?,?,?,'',?,?,?,'')`);
    for (const [id, state] of [
      [retry, 'attempted'],
      [abandon, 'context'],
    ] as const)
      insert.run(id, child, root, state, file, root, file, root, statSync(file).size);
    if (unknown)
      db.exec(`CREATE TRIGGER unknown_abandon BEFORE UPDATE ON messages
        WHEN NEW.state='abandoned' BEGIN SELECT RAISE(ROLLBACK, 'synthetic rollback'); END;`);
  }
  const events: DokanaEvent[] = [];
  const host = startDokanaHost(options, { ...inert, onEvent: (event) => void events.push(event) });
  await host.ready;
  const messages = async () => (await host.client.inspect()).messages;
  assert.deepEqual(
    (await messages()).map((m) => [m.id, m.state]),
    [
      [retry, 'needs_review'],
      [abandon, 'needs_review'],
    ],
  );
  assert.equal(
    events.some((event) => event.type === 'run_start'),
    false,
  );
  if (unknown) {
    await assert.rejects(host.client.decide(abandon, 'abandon', 'operator choice'));
    const failure = await host.fatal;
    await assert.rejects(host.close(), (error: unknown) => error === failure.error);
    await assert.rejects(host.client.inspect(), { code: 'CLOSED' });
    await assertWriterRetained();
    await failure.exitReady;
    process.exit(17);
  }
  try {
    assert.equal(await host.client.decide(abandon, 'abandon', 'operator choice'), undefined);
    assert.deepEqual(
      (await messages()).map((m) => [m.id, m.state]),
      [
        [retry, 'needs_review'],
        [abandon, 'abandoned'],
      ],
    );
    const replacement = await host.client.decide(retry, 'retry', 'operator choice');
    assert.ok(replacement && replacement !== retry);
    const after = await messages();
    assert.equal(after.find((m) => m.id === retry)?.state, 'abandoned');
    assert.deepEqual(
      after.filter((m) => m.retryOf).map((m) => [m.id, m.retryOf]),
      [[replacement, retry]],
    );
    await assert.rejects(host.client.decide(retry, 'retry', 'duplicate'), /not awaiting review/u);
  } finally {
    await host.close();
  }
}

async function assertWriterRetained() {
  const contender = startDokanaHost(options, inert);
  await assert.rejects(contender.ready, /locked/u);
  await contender.closePromise;
}

const injection =
  fault === 'exit-zero' ||
  fault === 'exit-nonzero' ||
  fault === 'prepare-ack' ||
  fault === 'finalize-ack'
    ? armHostFault(fault)
    : undefined;
const [workers, ports] = [new Set<Worker>(), new Set<MessagePort>()];
// The spies invoke both originals with their real receiver below.
// eslint-disable-next-line @typescript-eslint/unbound-method
const workerOn = Worker.prototype.on;
// eslint-disable-next-line @typescript-eslint/unbound-method
const portOn = MessagePort.prototype.on;
const spyWorker = mock.method(
  Worker.prototype,
  'on',
  function (this: Worker, ...args: Parameters<typeof workerOn>) {
    workers.add(this);
    return workerOn.apply(this, args);
  },
);
const spyPort = mock.method(
  MessagePort.prototype,
  'on',
  function (this: MessagePort, ...args: Parameters<typeof portOn>) {
    if (args[0] === 'message' && args[1].name === 'bootstrap') ports.add(this);
    return portOn.apply(this, args);
  },
);

let gated = false;
let notification: DokanaHostFatal | undefined;
let cleanupEntered = false;
const host = startDokanaHost(options, {
  bind: noop,
  gate() {
    gated = true;
  },
  cleanup() {
    cleanupEntered = true;
    if (fault === 'cleanup') throw new Error('Root cleanup failed');
    if (fault?.endsWith('-ack')) return;
    return new Promise<void>(() => undefined); // The exit budget must not wait forever.
  },
  onFatal(failure) {
    notification = failure;
  },
});
spyWorker.mock.restore();
spyPort.mock.restore();
const [storage, manager] = workers;
const [root] = ports;
assert.ok(storage && manager && root);
await host.ready;

switch (fault) {
  case 'exit-zero':
  case 'exit-nonzero': {
    assert.ok(injection);
    const exited = once(manager, 'exit');
    Atomics.store(injection, 0, 1);
    Atomics.notify(injection, 0);
    assert.deepEqual(await exited, [fault === 'exit-zero' ? 0 : 71]);
    break;
  }
  case 'prepare-ack':
  case 'finalize-ack':
    await assert.rejects(host.close(), { code: 'TEST_LOST_ACK' });
    assert.deepEqual(Array.from(injection ?? []), [1, 1, fault === 'prepare-ack' ? 0 : 1]);
    break;
  case 'manager':
    // Inject the exit observation before transport disconnect can mask the zero code.
    manager.emit('exit', 0);
    break;
  case 'storage':
  case 'storage-exit-probe':
    await storage.terminate();
    break;
  case 'root': {
    const disconnected = once(root, 'close');
    root.close();
    await disconnected;
    break;
  }
  case 'cleanup':
    await assert.rejects(host.close());
    break;
  default:
    assert.fail('Unknown fault test');
}

const failure = await host.fatal;
if (fault === 'manager') assert.match(failure.error.message, /Manager Worker exited \(0\)/u);
if (fault === 'root') assert.match(failure.error.message, /RPC port closed/u);
assert.equal(failure, notification);
assert.equal(gated, true);
assert.equal(host.ownership, 'fatal');
await assert.rejects(host.close(), (error: unknown) => error === failure.error);
await assert.rejects(host.client.inspect(), { code: 'CLOSED' });
if (fault === 'storage-exit-probe' || fault === 'finalize-ack') {
  // Section 6.3: hard Storage exit destroys the SQLite lock it owns. There is no
  // independent lock guardian. A completed finalize also releases the lock even
  // when its ACK is lost. Neither case proves a successful Host close.
  const contender = startDokanaHost(options, inert);
  try {
    await contender.ready;
    // In the Storage-exit case the cleanup hook entered and never resolved.
    assert.equal(cleanupEntered, true);
    assert.equal(host.ownership, 'fatal');
    process.stdout.write('writer acquired while original Host is fatal\n');
  } finally {
    await contender.close();
  }
} else if (fault !== 'storage') {
  // In particular, Manager exit must not release the live sibling Storage's lock.
  await assertWriterRetained();
}
await failure.exitReady;
process.exit(17);
