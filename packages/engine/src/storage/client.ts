import { MessageChannel, Worker } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import type { Delivery, MessageId, SessionId } from '../core/engine.js';
import { recordTiming, startTiming } from '../core/metrics.js';
import type { TimingSink } from '../core/metrics.js';
import { RpcError, RpcPeer } from '../core/rpc.js';
import type { Change, Identity } from '../core/store.js';
import type { Point } from '../core/wire.js';
import type {
  Completion,
  DecisionFence,
  LockOptions,
  StorageCommands,
  StorageReleaseTicket,
} from './protocol.js';
export type { StorageReleaseTicket } from './protocol.js';

type ClientCommands = StorageCommands & {
  prepareRelease(): StorageReleaseTicket;
  close(): void;
};

function startWorker(epoch: string, timing: boolean, businessPort?: MessagePort) {
  if (!epoch) throw new RangeError('Invalid Storage epoch');
  const worker = new Worker(new URL('./worker.js', import.meta.url), {
    workerData: { epoch, timing, businessPort },
    transferList: businessPort ? [businessPort] : [],
  });
  worker.on('error', () => {
    // RpcPeer reports the first fault. Later Worker errors must also be handled.
  });
  return worker;
}

/** Host owns this worker; transfer only businessPort to Manager. */
export function startStorage(epoch: string, onFault: (error: Error) => void, timing = false) {
  const { port1: businessPort, port2 } = new MessageChannel();
  const worker = startWorker(epoch, timing, port2);
  const ready = Promise.withResolvers<undefined>();
  void ready.promise.catch(() => undefined);
  let faulted = false;
  function fault(error: Error) {
    if (faulted) return;
    faulted = true;
    ready.reject(error);
    onFault(error);
  }
  const supervisor = new RpcPeer(worker, epoch, {
    event(op, arg) {
      if (op === 'ready' && arg === undefined) ready.resolve(undefined);
      else if (op === 'fault' && typeof arg === 'string') fault(new Error(arg));
      else throw new Error('Invalid Storage supervision event');
    },
    fault,
  });
  let finalizing = false;
  return {
    businessPort,
    ready: ready.promise,
    // This seals business, but is not evidence of retirement or lock release.
    fence: () => supervisor.call<undefined>('fence', undefined),
    async finalize(ticket: StorageReleaseTicket) {
      if (finalizing)
        throw new RpcError('Storage finalize already requested', 'not-applied', 'FINALIZE');
      finalizing = true;
      try {
        await supervisor.call<undefined>('finalize', ticket);
      } catch (error) {
        if (error instanceof RpcError && error.outcome === 'not-applied') finalizing = false;
        throw error;
      }
      // Only a received finalize ACK proves the outer fence is no longer held.
      supervisor.close();
      await worker.terminate();
    },
  };
}

/** Manager-side business client. It has no authority to release the writer fence. */
export class StorageClient {
  private readonly peer: RpcPeer;
  private preparing?: Promise<StorageReleaseTicket>;
  private prepared = false;

  constructor(
    endpoint: MessagePort | Worker,
    epoch: string,
    onChange: (change: Change) => void,
    onFault: (error: Error) => void,
    private readonly timing?: TimingSink,
  ) {
    this.peer = new RpcPeer(endpoint, epoch, {
      event(op, arg) {
        if (op === 'change') onChange(Object.freeze(arg) as Change);
        else if (
          op === 'timing' &&
          Array.isArray(arg) &&
          typeof arg[0] === 'string' &&
          typeof arg[1] === 'number'
        )
          recordTiming(timing, arg[0], arg[1]);
        else throw new Error('Unknown Storage event');
      },
      fault: (error) => {
        if (!this.prepared) onFault(error);
      },
    });
  }

  protected async call<K extends keyof ClientCommands>(
    op: K,
    ...args: Parameters<ClientCommands[K]>
  ) {
    const end = startTiming(this.timing, `storage.rpc.${op}`);
    try {
      return await this.peer.call<ReturnType<ClientCommands[K]>>(op, args);
    } finally {
      end();
    }
  }

  lock(options: LockOptions) {
    return this.call('lock', options);
  }
  init(identity: Identity, root: Point) {
    return this.call('init', identity, root);
  }
  recover(root: Point) {
    return this.call('recover', root);
  }
  snapshot() {
    return this.call('snapshot');
  }
  spawn(from: SessionId, profile?: string, text?: string, trigger?: MessageId | null) {
    return this.call('spawn', from, profile, text, trigger);
  }
  send(from: SessionId, to: SessionId, text: string, trigger?: MessageId | null, accepted?: Point) {
    return this.call('send', from, to, text, trigger, accepted);
  }
  stop(from: SessionId, child: SessionId, fenced: readonly SessionId[]) {
    return this.call('stop', from, child, fenced);
  }
  bind(id: SessionId, at: Point) {
    return this.call('bind', id, at);
  }
  next(to: SessionId) {
    return this.call('next', to);
  }
  attempt(id: MessageId, recipient: Point) {
    return this.call('attempt', id, recipient);
  }
  observe(to: SessionId, message: Delivery) {
    return this.call('observe', to, message);
  }
  settle(
    to: SessionId,
    at: Point,
    ids: readonly MessageId[],
    completion: Completion,
    targetPoint?: Point,
  ) {
    return this.call('settle', to, at, ids, completion, targetPoint);
  }
  interrupt(to: SessionId, reason: string, at?: Point, pending?: MessageId) {
    return this.call('interrupt', to, reason, at, pending);
  }
  decide(
    id: MessageId,
    choice: 'retry' | 'abandon',
    reason: string,
    fence: DecisionFence,
    at?: Point,
  ) {
    return this.call('decide', id, choice, reason, fence, at);
  }
  /** Seal business after draining and proving Runtime retirement; leave the Journal and fence open. */
  prepareRelease() {
    // Retain the promise even if its ACK is unknown. Never issue a second request.
    return (this.preparing ??= this.call('prepareRelease').then((ticket) => {
      this.prepared = true;
      return ticket;
    }));
  }
  protected disconnect() {
    this.peer.close();
  }
}

/** Compatibility path for callers that still own Storage in the Manager. */
export class Storage extends StorageClient {
  private readonly worker: Worker;
  private closing?: Promise<void>;

  constructor(
    epoch: string,
    onChange: (change: Change) => void,
    onFault: (error: Error) => void,
    timing?: TimingSink,
  ) {
    const worker = startWorker(epoch, !!timing);
    super(worker, epoch, onChange, onFault, timing);
    this.worker = worker;
  }
  close() {
    return (this.closing ??= this.call('close').then(async () => {
      // The acknowledgement proves journal close preceded release of the outer
      // fence. Never terminate a still-owning Storage worker on a failed RPC.
      this.disconnect();
      await this.worker.terminate();
    }));
  }
}
