import { Worker } from 'node:worker_threads';
import type { Delivery, MessageId, SessionId } from '../core/engine.js';
import { recordTiming, startTiming } from '../core/metrics.js';
import type { TimingSink } from '../core/metrics.js';
import { RpcPeer } from '../core/rpc.js';
import type { Change, Identity } from '../core/store.js';
import type { Point } from '../core/wire.js';
import type { Completion, DecisionFence, LockOptions, StorageCommands } from './protocol.js';

export class Storage {
  private readonly worker: Worker;
  private readonly peer: RpcPeer;
  private closing?: Promise<void>;

  constructor(
    epoch: string,
    onChange: (change: Change) => void,
    onFault: (error: Error) => void,
    private readonly timing?: TimingSink,
  ) {
    this.worker = new Worker(new URL('./worker.js', import.meta.url), {
      workerData: { epoch, timing: !!timing },
    });
    this.worker.on('error', () => {
      // RpcPeer reports faults while attached. A later Worker error after a
      // protocol fault must not become an unhandled EventEmitter error.
    });
    this.peer = new RpcPeer(this.worker, epoch, {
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
      fault: onFault,
    });
  }

  private async call<K extends keyof StorageCommands>(
    op: K,
    ...args: Parameters<StorageCommands[K]>
  ) {
    const end = startTiming(this.timing, `storage.rpc.${op}`);
    try {
      return await this.peer.call<ReturnType<StorageCommands[K]>>(op, args);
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
  close() {
    return (this.closing ??= this.call('close').then(async () => {
      // The acknowledgement proves journal close preceded release of the outer
      // fence. Never terminate a still-owning Storage worker on a failed RPC.
      this.peer.close();
      await this.worker.terminate();
    }));
  }
}
