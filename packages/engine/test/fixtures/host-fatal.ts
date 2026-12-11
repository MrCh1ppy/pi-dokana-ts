import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mock } from 'node:test';
import { MessagePort, Worker } from 'node:worker_threads';
import { startDokanaHost, type DokanaHostFatal, type DokanaHostOptions } from '@dokana/engine/host';

const fault = process.argv[2];
const options = JSON.parse(process.argv[3] ?? '') as DokanaHostOptions;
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
const noop = () => undefined;
const host = startDokanaHost(options, {
  bind: noop,
  gate() {
    gated = true;
  },
  cleanup() {
    if (fault === 'cleanup') throw new Error('Root cleanup failed');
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
  case 'manager':
    // Inject the exit observation before transport disconnect can mask the zero code.
    manager.emit('exit', 0);
    break;
  case 'storage':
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
if (fault !== 'storage') {
  const contender = startDokanaHost(options, { bind: noop, gate: noop, cleanup: noop });
  await assert.rejects(contender.ready, /locked/u);
  await contender.closePromise;
}
await failure.exitReady;
process.exit(17);
