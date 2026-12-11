import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import threads from 'node:worker_threads';
import type { MessagePort, WorkerOptions } from 'node:worker_threads';

const key = 'dokana:test:lost-spawn-ack';
const childKey = 'dokana:test:child-network-exit';
const hostKey = 'dokana:test:host-recovery';
type HostFault = 'exit-zero' | 'exit-nonzero' | 'prepare-ack' | 'finalize-ack';
interface HostInjection {
  mode: HostFault;
  counts: Int32Array<SharedArrayBuffer>;
}

export function armHostFault(mode: HostFault) {
  const counts = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  threads.setEnvironmentData(hostKey, { mode, counts } satisfies HostInjection);
  return counts;
}
export const childExitCode = 74;
export const staleRunText = 'synthetic wrong run text';
export const staleGenerationText = 'synthetic old generation text';
interface ChildProbe {
  wrongRunInjected: number;
  pendingAbort: number;
  exits: number;
  wrongGenerationInjected: number;
}
let childProbe: ChildProbe | undefined;

/** Host-side only: watch real Worker transport and kill exactly the activated child. */
export function armChildFailure(): ChildProbe {
  threads.setEnvironmentData(childKey, true);
  return (childProbe = {
    wrongRunInjected: 0,
    pendingAbort: 0,
    exits: 0,
    wrongGenerationInjected: 0,
  });
}

interface RuntimeFrame {
  type?: string;
  op?: string;
  id?: number;
  epoch?: string;
  sequence?: number;
  arg?: { parent?: string; runId?: string; type?: string; delta?: string };
}

function watchChild(worker: InstanceType<typeof threads.Worker>, stats: ChildProbe) {
  let child = false;
  let killed = false;
  let offset = 0;
  let lastEvent: RuntimeFrame | undefined;
  const post = worker.postMessage.bind(worker);
  worker.postMessage = (frame: RuntimeFrame, transferList) => {
    if (frame.type === 'request' && frame.op === 'activate') child = !!frame.arg?.parent;
    if (child && frame.type === 'request' && frame.op === 'abort' && typeof frame.id === 'number') {
      // RpcPeer has registered the interrupt as pending. The test-only child
      // preload exits on this envelope before the production abort handler runs.
      stats.pendingAbort++;
      killed = true;
    }
    post(frame, transferList);
  };
  worker.prependListener('message', (frame: RuntimeFrame) => {
    if (!child || frame.type !== 'event' || typeof frame.sequence !== 'number' || !frame.arg)
      return;
    if (frame.arg.delta === staleRunText || frame.arg.delta === staleGenerationText) return;
    if (frame.arg.type === 'started' && !offset) {
      // Use a valid transport sequence and this worker's epoch: Manager, not RpcPeer,
      // must ignore the wrong run. Shift real event sequences to leave the wire valid.
      stats.wrongRunInjected++;
      worker.emit('message', {
        ...frame,
        arg: { type: 'text', runId: 'synthetic-other-run', delta: staleRunText },
      });
      offset++;
    }
    frame.sequence += offset;
    lastEvent = frame;
  });
  worker.once('exit', () => {
    if (!killed) return;
    stats.exits++;
    // Simulate a late old-generation frame on the *retired* endpoint, after actual
    // RpcPeer exit handling. No live Worker is edited or replaced.
    queueMicrotask(() => {
      if (!lastEvent?.arg || lastEvent.sequence === undefined) return;
      stats.wrongGenerationInjected++;
      worker.emit('message', {
        ...lastEvent,
        epoch: `${lastEvent.epoch ?? ''}-retired-generation`,
        sequence: lastEvent.sequence + 1,
        arg: { type: 'text', runId: lastEvent.arg.runId, delta: staleGenerationText },
      });
    });
  });
}

type Mode = 'exit' | 'stay';
interface Injection {
  mode: Mode;
  count: Int32Array<SharedArrayBuffer>;
}
export const injectionExitCode = 73;
export const probe = { lostAck: 0, storageStarted: 1, runtimeExited: 2 } as const;

export function loseSpawnAck(mode: Mode): Int32Array<SharedArrayBuffer> {
  const count = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT));
  threads.setEnvironmentData(key, { mode, count } satisfies Injection);
  return count;
}

export function clearSpawnAckInjection(): void {
  threads.setEnvironmentData(key, undefined);
}

if (threads.isMainThread) {
  const Worker = threads.Worker;
  threads.Worker = class extends Worker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      const path = filename instanceof URL ? fileURLToPath(filename) : filename;
      const armed = threads.getEnvironmentData(key) as Injection | undefined;
      const host = threads.getEnvironmentData(hostKey) as HostInjection | undefined;
      const injectHost =
        host &&
        path.endsWith(host.mode.startsWith('exit-') ? '/manager/entry.js' : '/storage/worker.js');
      const injectChild = childProbe && path.endsWith('/runtime/entry.js');
      const inject =
        armed &&
        path.endsWith('/storage/worker.js') &&
        Atomics.add(armed.count, probe.storageStarted, 1) === 0;
      super(
        filename,
        inject || injectChild || injectHost
          ? {
              ...options,
              // node:test's process.execArgv can contain flags that explicit Worker argv rejects.
              execArgv: [...(options?.execArgv ?? []), '--import', import.meta.url],
            }
          : options,
      );
      if (injectHost) threads.setEnvironmentData(hostKey, undefined);
      if (path.endsWith('/runtime/entry.js')) {
        if (armed)
          this.once('exit', () => {
            Atomics.add(armed.count, probe.runtimeExited, 1);
            Atomics.notify(armed.count, probe.runtimeExited);
          });
        if (childProbe) watchChild(this, childProbe);
      }
    }
  };
  syncBuiltinESMExports();
} else if (threads.getEnvironmentData(hostKey)) {
  const { mode, counts } = threads.getEnvironmentData(hostKey) as HostInjection;
  if (mode === 'exit-zero' || mode === 'exit-nonzero') {
    // Wait off the event loop until the production Host has reported ready.
    const armed = Atomics.waitAsync(counts, 0, 0);
    const exit = () => process.exit(mode === 'exit-zero' ? 0 : 71);
    if (armed.async) void armed.value.then(exit);
    else exit();
  } else {
    const { businessPort } = threads.workerData as { businessPort?: MessagePort };
    const supervisor = threads.parentPort;
    if (!supervisor || !businessPort) throw new Error('Missing production Storage channels');
    const target = mode === 'prepare-ack' ? businessPort : supervisor;
    const ids = new Set<number>();
    supervisor.on('message', (frame: RuntimeFrame) => {
      if (frame.type === 'request' && frame.op === 'finalize') Atomics.add(counts, 2, 1);
    });
    target.on('message', (frame: RuntimeFrame) => {
      if (
        frame.type === 'request' &&
        frame.op === (mode === 'prepare-ack' ? 'prepareRelease' : 'finalize') &&
        frame.id !== undefined
      ) {
        ids.add(frame.id);
        Atomics.add(counts, 0, 1);
      }
    });
    const post = target.postMessage.bind(target);
    target.postMessage = (frame: RuntimeFrame & { version?: number }, transferList) => {
      if (frame.type === 'result' && frame.id !== undefined && ids.delete(frame.id)) {
        // The real operation completed. Drop only its successful reply and report ambiguity.
        Atomics.add(counts, 1, 1);
        post({
          ...frame,
          type: 'failure',
          error: { outcome: 'unknown', code: 'TEST_LOST_ACK', message: `Lost ${mode}` },
        });
      } else post(frame, transferList);
    };
  }
} else if (threads.getEnvironmentData(childKey) === true) {
  const port = threads.parentPort;
  if (!port) throw new Error('Missing Agent failure fixture port');
  let child = false;
  port.on('message', (frame: RuntimeFrame) => {
    if (frame.type !== 'request') return;
    if (frame.op === 'activate') child = !!frame.arg?.parent;
    if (child && frame.op === 'abort') process.exit(childExitCode);
  });
} else {
  const injection = threads.getEnvironmentData(key) as Injection | undefined;
  const port = threads.parentPort;
  if (!injection || !port) throw new Error('Missing Storage failure fixture configuration');
  const spawns = new Set<number>();
  port.on('message', (value: { type?: string; op?: string; id?: number }) => {
    if (value.type === 'request' && value.op === 'spawn' && typeof value.id === 'number')
      spawns.add(value.id);
  });
  const post = port.postMessage.bind(port);
  interface Envelope {
    type?: string;
    id?: number;
    version?: number;
    epoch?: string;
  }
  port.postMessage = (value: Envelope, transferList) => {
    if (value.type === 'result' && typeof value.id === 'number' && spawns.delete(value.id)) {
      // Successful response is produced only after Storage's synchronous transaction commits.
      // Suppress precisely this ACK; never replace a denial/protocol failure with a crash.
      Atomics.add(injection.count, probe.lostAck, 1);
      if (injection.mode === 'exit') process.exit(injectionExitCode);
      post({
        type: 'failure',
        id: value.id,
        version: value.version,
        epoch: value.epoch,
        error: {
          outcome: 'unknown',
          code: 'TEST_LOST_ACK',
          message: 'Synthetic lost spawn acknowledgement',
        },
      });
      return;
    }
    post(value, transferList);
  };
}
