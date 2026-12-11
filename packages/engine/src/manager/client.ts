import { MessageChannel, Worker, type MessagePort } from 'node:worker_threads';
import { recordTiming, type TimingSink } from '../core/metrics.js';
import { RpcError, RpcPeer } from '../core/rpc.js';
import type { RoleSpec } from '../core/wire.js';
import type { StorageReleaseTicket } from '../storage/client.js';
import type { DokanaEvent, ManagedDokana, OpenDokanaOptions } from './api.js';

export interface ManagerOptions extends Omit<OpenDokanaOptions, 'profile' | 'timing'> {
  epoch: string;
  profiles: readonly RoleSpec[];
}

export interface ManagerChannels {
  businessPort: MessagePort;
  rootPort: MessagePort;
}

export interface ManagerHooks {
  /** Transport/worker faults. Business faults arrive as Dokana `fault` events. */
  onFault?: (error: Error) => void;
  onEvent?: (event: DokanaEvent) => void;
  timing?: TimingSink;
}

type Commands = Omit<ManagedDokana<StorageReleaseTicket>, 'root' | 'branch' | 'subscribe'>;
export type ManagerReady = Pick<ManagedDokana, 'root' | 'branch'> & { engineEpoch: string };
export interface ManagerClient extends Commands {
  readonly ready: Promise<ManagerReady>;
  /** Thread exit observation, not proof of runtime retirement or writer release. */
  readonly exited: Promise<number>;
  subscribe(fn: (event: DokanaEvent) => void): () => void;
  /** Independent of close/ready. The Host must establish whether release is safe. */
  terminate(): Promise<number>;
}

export interface ManagerWorkerData {
  options: ManagerOptions;
  timing: boolean;
  transferList: [controlPort: MessagePort, businessPort: MessagePort, rootPort: MessagePort];
}

export function startManagerWorker(
  options: ManagerOptions,
  { businessPort, rootPort }: ManagerChannels,
  hooks: ManagerHooks = {},
): ManagerClient {
  const { epoch } = options;
  if (typeof epoch !== 'string' || !epoch.trim()) throw new RangeError('Invalid Manager epoch');
  const { port1: control, port2 } = new MessageChannel();
  const workerData: ManagerWorkerData = {
    options,
    timing: !!hooks.timing,
    transferList: [port2, businessPort, rootPort],
  };
  let worker: Worker;
  try {
    worker = new Worker(new URL('./entry.js', import.meta.url), {
      workerData,
      transferList: workerData.transferList,
      execArgv: [],
    });
  } catch (error) {
    control.close();
    port2.close();
    throw error;
  }

  const ready = Promise.withResolvers<ManagerReady>();
  void ready.promise.catch(() => undefined);
  const exited = Promise.withResolvers<number>();
  const listeners = new Set<(event: DokanaEvent) => void>();
  if (hooks.onEvent) listeners.add(hooks.onEvent);
  let failure: Error | undefined;
  let terminating: Promise<number> | undefined;
  let intentional = false;
  function fail(error: Error) {
    if (failure || intentional) return;
    failure = error;
    ready.reject(error);
    peer.close();
    control.close();
    listeners.clear();
    try {
      hooks.onFault?.(error);
    } catch {
      // An observer cannot change the failed transport outcome.
    }
  }
  const peer = new RpcPeer(control, epoch, {
    fault: fail,
    event(op, arg) {
      if (op === 'event' && (arg as DokanaEvent | undefined)?.engineEpoch === epoch) {
        for (const fn of [...listeners]) {
          if (!listeners.has(fn)) continue;
          try {
            fn(Object.freeze(arg as DokanaEvent));
          } catch {
            // Observers are not part of the protocol.
          }
        }
      } else if (
        op === 'timing' &&
        Array.isArray(arg) &&
        typeof arg[0] === 'string' &&
        typeof arg[1] === 'number'
      ) {
        recordTiming(hooks.timing, arg[0], arg[1]);
      } else throw new Error('Invalid Manager event');
    },
  });
  worker.on('error', fail);
  worker.once('exit', (code) => {
    exited.resolve(code);
    fail(new RpcError(`Manager Worker exited (${String(code)})`, 'unknown', 'MANAGER_EXITED'));
  });
  void peer.call<ManagerReady>('ready', undefined).then(ready.resolve, ready.reject);

  function checkAvailable() {
    if (failure || intentional)
      throw new RpcError('Manager Worker is unavailable', 'not-applied', 'CLOSED', {
        cause: failure,
      });
  }
  async function call<K extends keyof Commands>(
    op: K,
    ...args: Parameters<Commands[K]>
  ): Promise<Awaited<ReturnType<Commands[K]>>> {
    checkAvailable();
    try {
      return await peer.call<Awaited<ReturnType<Commands[K]>>>(op, args);
    } catch (error) {
      throw failure ?? error;
    }
  }
  let closing: Promise<StorageReleaseTicket> | undefined;
  return {
    ready: ready.promise,
    exited: exited.promise,
    submit: (id, text) => call('submit', id, text),
    steer: (id, runId, text) => call('steer', id, runId, text),
    prompt: (id, text) => call('prompt', id, text),
    interrupt: (id) => call('interrupt', id),
    inspect: () => call('inspect'),
    decide: (id, choice, reason) => call('decide', id, choice, reason),
    close: () => (closing ??= call('close')),
    subscribe(fn) {
      if (intentional || failure) return () => undefined;
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    terminate() {
      if (!terminating) {
        intentional = true;
        const error = new RpcError(
          'Manager Worker terminated by Host',
          'unknown',
          'MANAGER_TERMINATED',
        );
        ready.reject(error);
        peer.close();
        control.close();
        listeners.clear();
        // Use the exit event for the actual code, even if the thread already exited.
        terminating = worker.terminate().then(() => exited.promise);
      }
      return terminating;
    },
  };
}
