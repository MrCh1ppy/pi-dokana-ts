import { parentPort, workerData } from 'node:worker_threads';
import { RpcError, RpcPeer } from '../core/rpc.js';
import { UncertainJournalError } from '../sqlite/journal.js';
import type { StorageCommands } from './protocol.js';
import { StorageService } from './service.js';

if (!parentPort) throw new Error('Missing Storage worker parent port');
const { epoch, timing } = workerData as { epoch: string; timing: boolean };
const service = new StorageService(
  (change) => {
    try {
      peer.emit('change', change);
    } catch (cause) {
      throw new RpcError('Failed to publish committed Storage change', 'unknown', 'CHANGE', {
        cause,
      });
    }
  },
  timing
    ? (name, duration) => {
        peer.emit('timing', [name, duration]);
      }
    : undefined,
);
const commands = [
  'lock',
  'init',
  'recover',
  'snapshot',
  'spawn',
  'send',
  'stop',
  'bind',
  'next',
  'attempt',
  'observe',
  'settle',
  'interrupt',
  'decide',
  'close',
] as const satisfies readonly (keyof StorageCommands)[];
const allowed = new Set<string>(commands);
let fault: RpcError | undefined;

function invoke(op: (typeof commands)[number], args: unknown[]) {
  const command = service[op] as (...tuple: unknown[]) => unknown;
  return command.apply(service, args);
}

const peer = new RpcPeer(parentPort, epoch, {
  request(op, arg) {
    if (!allowed.has(op) || !Array.isArray(arg))
      throw new RpcError('Invalid Storage command', 'not-applied', 'PROTOCOL');
    if (fault && op !== 'close')
      throw new RpcError('Storage epoch is faulted', 'not-applied', 'STORAGE_FAULTED', {
        cause: fault,
      });
    try {
      return invoke(op as (typeof commands)[number], arg);
    } catch (error) {
      if (error instanceof RpcError) {
        if (error.outcome === 'unknown') fault ??= error;
        throw error;
      }
      const message = error instanceof Error ? error.message : 'Storage command failed';
      const uncertain = error instanceof UncertainJournalError || op === 'close';
      const failure = new RpcError(
        message,
        uncertain ? 'unknown' : 'not-applied',
        uncertain ? 'STORAGE_UNCERTAIN' : 'STORAGE_REJECTED',
        { cause: error },
      );
      // Latch here, synchronously, before RPC sends a failure reply. Another
      // request may already be queued while Manager is still awaiting this one.
      if (uncertain) fault ??= failure;
      throw failure;
    }
  },
  // A protocol fault is not proof that runtimes have retired. Retain the
  // writer fence; closing the whole process safely destroys both domains.
  fault() {
    parentPort?.ref();
  },
});
