import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { startTiming, type TimingSink } from '../core/metrics.js';
import { RpcError, RpcPeer } from '../core/rpc.js';
import type { Point } from '../core/wire.js';
import { agentWorkerEpoch } from './protocol.js';
import type {
  AgentActivation,
  AgentEvent,
  AgentInput,
  AgentPrepare,
  AgentPrepared,
  AgentToolCall,
} from './protocol.js';

export interface AgentWorkerHandlers {
  event(event: AgentEvent): void;
  tool(call: AgentToolCall): unknown;
  fault(error: Error): void;
}

const SHUTDOWN_GRACE_MS = 5_000;

export class AgentWorkerClient {
  private readonly worker: Worker;
  private readonly peer: RpcPeer;
  private closing: Promise<void> | undefined;
  private failure: Error | undefined;
  private exitCode: number | undefined;
  private readonly timing: TimingSink | undefined;

  constructor(
    epoch: string,
    handlers: AgentWorkerHandlers,
    generation: string = randomUUID(),
    options: { timing?: TimingSink } = {},
  ) {
    const identity = { epoch, generation };
    const rpcEpoch = agentWorkerEpoch(identity);
    this.timing = options.timing;
    this.worker = new Worker(new URL('./entry.js', import.meta.url), {
      workerData: identity,
      // Entry always executes emitted JS, independently of Manager's process flags/loaders.
      execArgv: [],
    });
    // Confirm exit before RpcPeer announces TRANSPORT failure and Manager begins retirement.
    this.worker.once('exit', (code) => {
      this.exitCode = code;
    });
    const noteFault = (error: Error) => {
      if (this.failure) return;
      this.failure = error;
      if (this.closing) return;
      try {
        handlers.fault(error);
      } catch {
        // Diagnostics cannot hide a failed worker or cause an uncaught EventEmitter error.
      }
    };
    this.peer = new RpcPeer(this.worker, rpcEpoch, {
      request: (op, arg) => {
        if (op !== 'tool' || this.failure || this.closing)
          throw new RpcError('Agent Worker tool request unavailable', 'not-applied', 'CLOSED');
        return handlers.tool(arg as AgentToolCall);
      },
      event: (op, arg) => {
        if (op !== 'agent') throw new Error(`Unexpected Agent Worker event: ${op}`);
        if (!this.failure) handlers.event(arg as AgentEvent);
      },
      fault: noteFault,
    });
    // RpcPeer detaches error listeners at its first fault; keep a guard until thread exit.
    this.worker.on('error', noteFault);
  }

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
    this.closing ??= this.dispose();
    return this.closing;
  }

  private async dispose(): Promise<void> {
    const finish = startTiming(this.timing, 'agent.close');
    let timer: NodeJS.Timeout | undefined;
    let rejected: RpcError | undefined;
    try {
      try {
        if (this.failure) throw this.failure;
        await Promise.race([
          this.peer.call('close', undefined),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(new Error('Graceful Agent Worker shutdown timed out'));
            }, SHUTDOWN_GRACE_MS);
          }),
        ]);
      } catch (cause) {
        if (
          this.exitCode !== undefined &&
          cause instanceof RpcError &&
          cause.code === 'TRANSPORT'
        ) {
          // No local forced termination was used. This proves thread exit, not SDK cleanup
          // or cancellation of external tool effects, and does not resolve pending RPCs.
          rejected = new RpcError(
            `Agent Worker already exited (${String(this.exitCode)})`,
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
      if (this.exitCode === undefined) {
        try {
          await this.worker.terminate();
        } catch (cause) {
          throw new RpcError(
            'Agent Worker exit could not be confirmed',
            'unknown',
            'CLOSE_FORCED',
            { cause },
          );
        }
      }
      if (rejected) throw rejected;
    } finally {
      clearTimeout(timer);
      this.peer.close();
      finish();
    }
  }
}
