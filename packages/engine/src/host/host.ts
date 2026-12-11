import { randomUUID } from 'node:crypto';
import { MessageChannel } from 'node:worker_threads';
import { RpcError } from '../core/rpc.js';
import type { DokanaEvent } from '../manager/api.js';
import {
  startManagerWorker,
  type ManagerClient,
  type ManagerOptions,
  type ManagerReady,
} from '../manager/client.js';
import { startStorage } from '../storage/client.js';
import { attachMainRoot, type MainRootHooks } from './main-root.js';

export type { AdmissionReceipt, UserSubmit } from '../manager/api.js';
export type { ManagerReady } from '../manager/client.js';
export type { MainRootHooks, RuntimeBinding } from './main-root.js';

export type DokanaHostOptions = Omit<ManagerOptions, 'epoch'>;
export type DokanaHostClient = Omit<ManagerClient, 'ready' | 'exited' | 'close' | 'terminate'>;

export interface DokanaHostFatal {
  readonly error: Error;
  /** Best-effort cleanup budget, not a release proof. The process owner must then exit nonzero. */
  readonly exitReady: Promise<void>;
}

export interface DokanaHostHooks extends MainRootHooks {
  onEvent?(event: DokanaEvent): void;
  onFatal?(failure: DokanaHostFatal): void;
}

export interface DokanaHost {
  readonly engineEpoch: string;
  readonly ownership: 'starting' | 'open' | 'closing' | 'closed' | 'fatal';
  readonly ready: Promise<ManagerReady>;
  readonly client: DokanaHostClient;
  /** Can be called before ready. Do not await it from bind, gate, or cleanup. */
  close(): Promise<void>;
  /** Also settles after automatic startup cleanup. Fulfillment proves writer release. */
  readonly closePromise: Promise<void>;
  readonly fatal: Promise<DokanaHostFatal>;
}

const CLOSE_LIMIT_MS = 35_000;
const FATAL_GRACE_MS = 1_000;

/** Starts the production Host synchronously. Only it can authorize writer release. */
export function startDokanaHost(options: DokanaHostOptions, hooks: DokanaHostHooks): DokanaHost {
  const engineEpoch = randomUUID();
  const snapshot = structuredClone(options); // Reject uncloneable config before acquiring anything.
  const ready = Promise.withResolvers<ManagerReady>();
  const closed = Promise.withResolvers<undefined>();
  const fatal = Promise.withResolvers<DokanaHostFatal>();
  void ready.promise.catch(() => undefined);
  void closed.promise.catch(() => undefined);

  let ownership: DokanaHost['ownership'] = 'starting';
  let failure: Error | undefined;
  let gated = false;
  let closeTimer: NodeJS.Timeout | undefined;
  let storage: ReturnType<typeof startStorage> | undefined;
  let root: ReturnType<typeof attachMainRoot> | undefined;
  let manager: ManagerClient | undefined;
  const unavailable = () =>
    new RpcError('Dokana Host is not open', 'not-applied', 'CLOSED', { cause: failure });
  function checkClosing() {
    if (failure) throw failure;
  }

  function gateView() {
    if (gated) return;
    gated = true;
    hooks.gate();
  }

  function fail(cause: unknown) {
    if (ownership === 'fatal' || ownership === 'closed') return;
    ownership = 'fatal';
    failure = cause instanceof Error ? cause : new Error('Dokana Host fault', { cause });
    clearTimeout(closeTimer);
    ready.reject(failure);
    closed.reject(failure);

    // Seal business but retain Storage and its writer fence. Neither a thread exit nor
    // emergency root cleanup is permission to finalize. The CLI exits the entire process.
    const exitReady = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, FATAL_GRACE_MS);
      const cleanup = [() => storage?.fence(), () => root?.cleanup(), () => manager?.terminate()];
      void Promise.allSettled(cleanup.map((fn) => Promise.resolve().then<unknown>(fn))).then(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    try {
      gateView();
    } catch {
      // Even a bad view cannot prevent fatal notification and process exit.
    }
    const notice: DokanaHostFatal = { error: failure, exitReady };
    fatal.resolve(notice);
    try {
      hooks.onFatal?.(notice);
    } catch {
      // Observers cannot change the outcome; `fatal` carries the same notice.
    }
  }

  try {
    storage = startStorage(engineEpoch, fail, !!hooks.timing);
    const { port1, port2 } = new MessageChannel();
    try {
      root = attachMainRoot(
        port1,
        engineEpoch,
        {
          bind: (binding, signal) => hooks.bind(binding, signal),
          gate: gateView,
          cleanup: () => hooks.cleanup(),
          ...(hooks.timing ? { timing: hooks.timing } : {}),
        },
        fail,
      );
      manager = startManagerWorker(
        { ...snapshot, epoch: engineEpoch },
        { businessPort: storage.businessPort, rootPort: port2 },
        {
          onFault: fail,
          onEvent(event) {
            if (event.type === 'fault') fail(new Error(event.message));
            hooks.onEvent?.(event);
          },
          ...(hooks.timing ? { timing: hooks.timing } : {}),
        },
      );
    } catch (error) {
      port1.close();
      port2.close();
      storage.businessPort.close();
      throw error;
    }

    void Promise.all([manager.ready, storage.ready]).then(
      ([value]) => {
        if (ownership !== 'starting') return;
        ownership = 'open';
        ready.resolve(value);
      },
      (error: unknown) => {
        ready.reject(error);
        // A startup rejection (e.g. contention) can still yield a release ticket.
        void close();
      },
    );
  } catch (error) {
    fail(error);
  }

  function close(): Promise<void> {
    if (ownership !== 'starting' && ownership !== 'open') return closed.promise;
    const starting = ownership === 'starting';
    ownership = 'closing';
    ready.reject(unavailable());
    closeTimer = setTimeout(() => {
      fail(new Error('Dokana Host shutdown timed out; release not proven'));
    }, CLOSE_LIMIT_MS);
    void (async () => {
      if (!manager || !root || !storage) throw unavailable();
      gateView();
      checkClosing();
      // Interrupt a pending bind without waiting for Manager's startup/recipient queues.
      // Once open, only gate the view: Manager still needs live root RPC to quiesce runs.
      if (starting) root.gate();
      const ticket = await manager.close();
      checkClosing();
      // Startup may have rejected before even sending root bootstrap.
      if (starting) await root.cleanup();
      await root.disposed;
      checkClosing();
      await storage.finalize(ticket);
      checkClosing();
      await manager.terminate();
      checkClosing();
      clearTimeout(closeTimer);
      ownership = 'closed';
      closed.resolve(undefined);
    })().catch(fail);
    return closed.promise;
  }

  function current(): ManagerClient {
    if (ownership !== 'open' || !manager) throw unavailable();
    return manager;
  }

  const client: DokanaHostClient = {
    async submit(request) {
      return current().submit(request);
    },
    async prompt(id, text) {
      return current().prompt(id, text);
    },
    async interrupt(id) {
      return current().interrupt(id);
    },
    async inspect() {
      return current().inspect();
    },
    async decide(id, choice, reason) {
      return current().decide(id, choice, reason);
    },
    subscribe(fn) {
      return manager?.subscribe(fn) ?? (() => undefined);
    },
  };
  return {
    engineEpoch,
    get ownership() {
      return ownership;
    },
    ready: ready.promise,
    client,
    close,
    closePromise: closed.promise,
    fatal: fatal.promise,
  };
}
