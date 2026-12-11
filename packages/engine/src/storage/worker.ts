import { randomUUID } from 'node:crypto';
import { parentPort, workerData } from 'node:worker_threads';
import type { MessagePort } from 'node:worker_threads';
import { RpcError, RpcPeer } from '../core/rpc.js';
import { UncertainJournalError } from '../sqlite/journal.js';
import type { StorageCommands } from './protocol.js';
import { StorageService } from './service.js';

if (!parentPort) throw new Error('Missing Storage worker parent port');
const { epoch, timing, businessPort } = workerData as {
  epoch: string;
  timing: boolean;
  businessPort?: MessagePort;
};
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
] as const satisfies readonly (keyof StorageCommands)[];
const allowed = new Set<string>(commands);
let fault: Error | undefined;
let fenced = false;
let preparing = false;
let ticket: string | undefined;

function latch(error: Error) {
  if (fault) return;
  fault = error;
  parentPort?.ref();
  try {
    supervisor?.emit('fault', error.message);
  } catch {
    // Unreachable supervision cannot authorize release. Keep the worker alive.
  }
}

function storageFailure(error: unknown, closing: boolean) {
  const uncertain = closing || error instanceof UncertainJournalError;
  const failure =
    error instanceof RpcError && !closing
      ? error
      : new RpcError(
          error instanceof Error ? error.message : 'Storage command failed',
          uncertain ? 'unknown' : 'not-applied',
          uncertain ? 'STORAGE_UNCERTAIN' : 'STORAGE_REJECTED',
          { cause: error },
        );
  if (failure.outcome === 'unknown') latch(failure);
  return failure;
}

function invoke(op: (typeof commands)[number], args: unknown[]) {
  const command = service[op] as (...tuple: unknown[]) => unknown;
  return command.apply(service, args);
}

const peer = new RpcPeer(businessPort ?? parentPort, epoch, {
  request(op, arg) {
    const legacyClose = !businessPort && op === 'close';
    const prepare = !!businessPort && op === 'prepareRelease';
    if (!Array.isArray(arg) || (!legacyClose && !prepare && !allowed.has(op)))
      throw new RpcError('Invalid Storage command', 'not-applied', 'PROTOCOL');
    if (prepare) {
      if (arg.length || preparing)
        throw new RpcError('Invalid or repeated Storage prepareRelease', 'not-applied', 'RELEASE');
      preparing = true;
      try {
        // Only supervision may close the Journal and release the writer fence.
        return (ticket = randomUUID());
      } catch (error) {
        throw storageFailure(error, true);
      }
    }
    if (!legacyClose && fault)
      throw new RpcError('Storage epoch is faulted', 'not-applied', 'STORAGE_FAULTED', {
        cause: fault,
      });
    if (!legacyClose && (fenced || preparing))
      throw new RpcError('Storage business is fenced', 'not-applied', 'STORAGE_FENCED');
    try {
      if (legacyClose) {
        service.close();
        return;
      }
      return invoke(op as (typeof commands)[number], arg);
    } catch (error) {
      // Latch here, synchronously, before RPC sends a failure reply. Another
      // request may already be queued while Manager is still awaiting this one.
      throw storageFailure(error, legacyClose);
    }
  },
  // A protocol fault is not proof that runtimes have retired. Retain the
  // writer fence; closing the whole process safely destroys both domains.
  fault: latch,
});

const supervisor = businessPort
  ? new RpcPeer(parentPort, epoch, {
      request(op, arg) {
        if (op === 'fence' && arg === undefined) {
          fenced = true;
          return;
        }
        if (op !== 'finalize' || !ticket || arg !== ticket)
          throw new RpcError(
            'Invalid Storage finalize request or ticket',
            'not-applied',
            'FINALIZE',
          );
        // Consume before closing the Journal, then release the writer fence before replying.
        ticket = undefined;
        try {
          service.close();
        } catch (error) {
          throw storageFailure(error, true);
        }
      },
      fault: latch,
    })
  : undefined;
supervisor?.emit('ready', undefined);
