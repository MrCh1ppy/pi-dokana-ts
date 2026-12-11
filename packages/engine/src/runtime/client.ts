import { randomUUID } from 'node:crypto';
import { Worker, type MessagePort } from 'node:worker_threads';
import { startTiming, type TimingSink } from '../core/metrics.js';
import { RpcError, RpcPeer } from '../core/rpc.js';
import type { Point } from '../core/wire.js';
import { agentWorkerEpoch, ROOT_BOOTSTRAP } from './protocol.js';
import type {
  AgentActivation,
  AgentEvent,
  AgentInput,
  AgentPrepare,
  AgentPrepared,
  AgentToolCall,
  AgentWorkerIdentity,
} from './protocol.js';

export interface RuntimeHandlers {
  event(event: AgentEvent): void;
  tool(call: AgentToolCall): unknown;
  fault(error: Error): void;
}

export type AgentWorkerHandlers = RuntimeHandlers;

export interface RuntimePeer {
  prepare(options: AgentPrepare): Promise<AgentPrepared>;
  activate(options: AgentActivation): Promise<void>;
  position(): Promise<Point>;
  admit(input: AgentInput): Promise<void>;
  steer(input: AgentInput): Promise<void>;
  abort(): Promise<void>;
  close(): Promise<void>;
}

/** Owns the Manager end of a dedicated, transferred root port. */
export function connectRootPeer(
  port: MessagePort,
  identity: AgentWorkerIdentity,
  handlers: RuntimeHandlers,
  options: { timing?: TimingSink; localCleanup?: () => Promise<void> } = {},
): RuntimePeer {
  const { epoch, generation } = identity;
  // MessagePort FIFO guarantees this frame precedes all RpcPeer traffic.
  agentWorkerEpoch({ epoch, generation });
  port.postMessage({ type: ROOT_BOOTSTRAP, epoch, generation });
  return new PortRuntimePeer(
    port,
    { epoch, generation },
    handlers,
    async (requestClose) => {
      try {
        if (options.localCleanup) {
          await requestClose().catch(() => undefined);
        } else {
          await requestClose();
        }
      } finally {
        port.close();
        await options.localCleanup?.();
      }
    },
    options.timing,
  );
}

export class PortRuntimePeer implements RuntimePeer {
  private readonly peer: RpcPeer;
  private closing: Promise<void> | undefined;
  private failure: Error | undefined;

  constructor(
    port: Worker | MessagePort,
    identity: AgentWorkerIdentity,
    private readonly handlers: RuntimeHandlers,
    private readonly dispose: (requestClose: () => Promise<void>) => Promise<void>,
    private readonly timing?: TimingSink,
  ) {
    this.peer = new RpcPeer(port, agentWorkerEpoch(identity), {
      request: (op, arg) => {
        if (op !== 'tool' || this.failure || this.closing)
          throw new RpcError('Agent Worker tool request unavailable', 'not-applied', 'CLOSED');
        return handlers.tool(arg as AgentToolCall);
      },
      event: (op, arg) => {
        if (op !== 'agent') throw new Error(`Unexpected Agent Worker event: ${op}`);
        if (!this.failure) handlers.event(arg as AgentEvent);
      },
      fault: this.noteFault,
    });
  }

  protected readonly noteFault = (error: Error) => {
    if (this.failure) return;
    this.failure = error;
    if (this.closing) return;
    try {
      this.handlers.fault(error);
    } catch {
      // Diagnostics cannot hide a failed runtime or cause an uncaught EventEmitter error.
    }
  };

  private async call<T>(op: string, payload?: unknown): Promise<T> {
    if (this.closing || this.failure)
      throw new RpcError('Agent Worker is unavailable', 'not-applied', 'CLOSED');
    const finish = startTiming(this.timing, `agent.${op}`);
    try {
      return await this.peer.call<T>(op, payload);
    } finally {
      finish();
    }
  }

  prepare(options: AgentPrepare): Promise<AgentPrepared> {
    return this.call('prepare', options);
  }

  activate(options: AgentActivation): Promise<void> {
    return this.call('activate', options);
  }

  position(): Promise<Point> {
    return this.call('position');
  }

  admit(input: AgentInput): Promise<void> {
    return this.call('admit', input);
  }

  steer(input: AgentInput): Promise<void> {
    return this.call('steer', input);
  }

  abort(): Promise<void> {
    return this.call('abort');
  }

  close(): Promise<void> {
    this.closing ??= this.closePeer();
    return this.closing;
  }

  private async closePeer(): Promise<void> {
    const finish = startTiming(this.timing, 'agent.close');
    try {
      await this.dispose(async () => {
        if (this.failure) throw this.failure;
        await this.peer.call('close', undefined);
      });
    } finally {
      this.peer.close();
      finish();
    }
  }
}

const SHUTDOWN_GRACE_MS = 5_000;

export class AgentWorkerClient extends PortRuntimePeer {
  private readonly worker: Worker;

  constructor(
    epoch: string,
    handlers: AgentWorkerHandlers,
    generation: string = randomUUID(),
    options: { timing?: TimingSink } = {},
  ) {
    const identity = { epoch, generation };
    agentWorkerEpoch(identity); // Reject invalid identities before starting a thread.
    const worker = new Worker(new URL('./entry.js', import.meta.url), {
      workerData: identity,
      execArgv: [],
    });
    let exitCode: number | undefined;
    // Confirm exit before RpcPeer announces TRANSPORT failure and Manager begins retirement.
    worker.once('exit', (code) => {
      exitCode = code;
    });
    super(
      worker,
      identity,
      handlers,
      (requestClose) => disposeWorker(worker, () => exitCode, requestClose),
      options.timing,
    );
    // RpcPeer detaches error listeners at its first fault; keep a guard until thread exit.
    this.worker = worker;
    this.worker.on('error', this.noteFault);
  }
}

async function disposeWorker(
  worker: Worker,
  exited: () => number | undefined,
  requestClose: () => Promise<void>,
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  let rejected: RpcError | undefined;
  try {
    try {
      await Promise.race([
        requestClose(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error('Graceful Agent Worker shutdown timed out'));
          }, SHUTDOWN_GRACE_MS);
        }),
      ]);
    } catch (cause) {
      const exitCode = exited();
      if (exitCode !== undefined && cause instanceof RpcError && cause.code === 'TRANSPORT') {
        // No local forced termination was used. This proves thread exit, not SDK cleanup
        // or cancellation of external tool effects, and does not resolve pending RPCs.
        rejected = new RpcError(
          `Agent Worker already exited (${String(exitCode)})`,
          'unknown',
          'RUNTIME_EXITED',
          { cause },
        );
      } else {
        rejected = new RpcError(
          'Agent Worker did not dispose gracefully',
          'unknown',
          'CLOSE_FORCED',
          {
            cause,
          },
        );
      }
    }
    // Prove thread exit even on failure; a forced exit is NOT evidence that tool cleanup ran.
    if (exited() === undefined) {
      try {
        await worker.terminate();
      } catch (cause) {
        throw new RpcError('Agent Worker exit could not be confirmed', 'unknown', 'CLOSE_FORCED', {
          cause,
        });
      }
    }
    if (rejected) throw rejected;
  } finally {
    clearTimeout(timer);
  }
}
