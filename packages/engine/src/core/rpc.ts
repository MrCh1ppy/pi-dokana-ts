import type { MessagePort, Worker } from 'node:worker_threads';

export type RpcOutcome = 'not-applied' | 'unknown';

/** Use 'not-applied' from a handler only when no effect of that request can have committed. */
export class RpcError extends Error {
  override name = 'RpcError';

  constructor(
    message: string,
    readonly outcome: RpcOutcome,
    readonly code: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}

interface Handlers {
  request?: (op: string, arg: unknown) => unknown;
  event?: (op: string, arg: unknown) => void;
  fault?: (err: Error) => void;
}

export interface RpcLimits {
  maxPending?: number;
  maxIncoming?: number;
  timeoutMs?: number;
}

type Failure = Pick<RpcError, 'message' | 'outcome' | 'code'>;
type Payload =
  | { type: 'request'; id: number; op: string; arg: unknown }
  | { type: 'result'; id: number; value: unknown }
  | { type: 'failure'; id: number; error: Failure }
  | { type: 'event'; sequence: number; op: string; arg: unknown }
  | { type: 'fault'; message: string };

interface Pending {
  resolve: (value: unknown) => void;
  reject: (reason: RpcError) => void;
  timer: NodeJS.Timeout;
}

const VERSION = 1;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function nonempty(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function failure(value: unknown): value is Failure {
  return (
    record(value) &&
    typeof value['message'] === 'string' &&
    (value['outcome'] === 'not-applied' || value['outcome'] === 'unknown') &&
    nonempty(value['code'])
  );
}

function handlerFailure(reason: unknown): Failure {
  try {
    if (reason instanceof RpcError && failure(reason)) {
      return { message: reason.message, outcome: reason.outcome, code: reason.code };
    }
    const message = reason instanceof Error ? reason.message : reason;
    if (typeof message === 'string') return { message, outcome: 'unknown', code: 'REMOTE' };
  } catch {
    // A thrown object can itself throw when inspected (e.g. an Error with an accessor).
  }
  return { message: 'RPC request handler threw', outcome: 'unknown', code: 'REMOTE' };
}

/** One protocol peer per dedicated endpoint. Owns listeners, not the port/worker lifecycle. */
export class RpcPeer {
  private readonly pending = new Map<number, Pending>();
  private readonly maxPending: number;
  private readonly maxIncoming: number;
  private readonly timeoutMs: number;
  private incoming = 0;
  private requestId = 0;
  private lastRequestId = 0;
  private sequence = 0;
  private lastSequence = 0;
  private closed = false;

  constructor(
    private readonly port: Worker | MessagePort,
    private readonly epoch: string,
    private readonly handlers: Handlers,
    limits: RpcLimits = {},
  ) {
    this.maxPending = limits.maxPending ?? 64;
    this.maxIncoming = limits.maxIncoming ?? 64;
    this.timeoutMs = limits.timeoutMs ?? 30_000;
    if (
      !nonempty(epoch) ||
      !positive(this.maxPending) ||
      !positive(this.maxIncoming) ||
      !positive(this.timeoutMs) ||
      this.timeoutMs > 2_147_483_647
    ) {
      throw new RangeError('Invalid RPC epoch or limits');
    }
    port.on('message', this.onMessage);
    port.on('messageerror', this.onMessageError);
    port.on('error', this.onError);
    port.on('exit', this.onExit);
    port.on('close', this.onClose);
  }

  async call<T>(op: string, arg: unknown): Promise<T> {
    if (this.closed) throw new RpcError('RPC peer is closed', 'not-applied', 'CLOSED');
    if (!nonempty(op)) throw new RpcError('Invalid RPC operation', 'not-applied', 'PROTOCOL');
    if (this.pending.size >= this.maxPending) {
      throw new RpcError('RPC outgoing limit exceeded', 'not-applied', 'BACKPRESSURE');
    }
    if (this.requestId === Number.MAX_SAFE_INTEGER) {
      this.fail(new RpcError('RPC request IDs exhausted', 'unknown', 'PROTOCOL'));
      throw new RpcError('RPC request IDs exhausted', 'not-applied', 'PROTOCOL');
    }
    const id = ++this.requestId;
    const result = await new Promise<unknown>((resolve, reject: (reason: RpcError) => void) => {
      const timer = setTimeout(() => {
        // Without a reply the operation may have already committed. Fail this epoch rather than
        // accepting later observations from a peer whose state can no longer be trusted.
        this.fail(new RpcError(`RPC ${op} timed out`, 'unknown', 'TIMEOUT'));
      }, this.timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.send({ type: 'request', id, op, arg });
      } catch (cause) {
        this.take(id)?.reject(
          new RpcError(`Could not post RPC ${op}`, 'not-applied', 'POST', { cause }),
        );
      }
    });
    // The operation-specific codec belongs to the caller; this transport validates envelopes only.
    return result as T;
  }

  emit(op: string, arg: unknown): void {
    if (this.closed) throw new RpcError('RPC peer is closed', 'not-applied', 'CLOSED');
    try {
      if (!nonempty(op) || this.sequence === Number.MAX_SAFE_INTEGER) {
        throw new Error('Invalid RPC event operation or sequence');
      }
      this.send({ type: 'event', sequence: ++this.sequence, op, arg });
    } catch (cause) {
      this.fail(new RpcError(`Could not post RPC event ${op}`, 'unknown', 'TRANSPORT', { cause }));
      throw new RpcError(`Could not post RPC event ${op}`, 'not-applied', 'POST', { cause });
    }
  }

  close(): void {
    this.disconnect(new RpcError('RPC peer closed', 'unknown', 'CLOSED'));
  }

  private send(payload: Payload): void {
    this.port.postMessage({ version: VERSION, epoch: this.epoch, ...payload });
  }

  private take(id: number): Pending | undefined {
    const pending = this.pending.get(id);
    if (pending) {
      this.pending.delete(id);
      clearTimeout(pending.timer);
    }
    return pending;
  }

  private disconnect(error: RpcError): void {
    if (this.closed) return;
    this.closed = true;
    this.port.off('message', this.onMessage);
    this.port.off('messageerror', this.onMessageError);
    this.port.off('error', this.onError);
    this.port.off('exit', this.onExit);
    this.port.off('close', this.onClose);
    for (const id of this.pending.keys()) this.take(id)?.reject(error);
  }

  private fail(error: RpcError, notify = true): void {
    if (this.closed) return;
    this.disconnect(error);
    if (notify) {
      try {
        this.send({ type: 'fault', message: error.message });
      } catch {
        // A dead port cannot receive this best-effort signal. Its own timeout/lifecycle still wins.
      }
    }
    this.handlers.fault?.(error);
  }

  private readonly onMessageError = (cause: Error): void => {
    this.fail(
      new RpcError('RPC message could not be deserialized', 'unknown', 'TRANSPORT', { cause }),
    );
  };

  private readonly onError = (cause: Error): void => {
    this.fail(new RpcError('RPC port error', 'unknown', 'TRANSPORT', { cause }), false);
  };

  private readonly onExit = (code: number): void => {
    this.fail(new RpcError(`RPC worker exited (${String(code)})`, 'unknown', 'TRANSPORT'), false);
  };

  private readonly onClose = (): void => {
    this.fail(new RpcError('RPC port closed', 'unknown', 'TRANSPORT'), false);
  };

  private readonly onMessage = (message: unknown): void => {
    if (this.closed) return;
    if (record(message) && message['version'] === VERSION && message['epoch'] === this.epoch) {
      const id = message['id'];
      const op = message['op'];
      switch (message['type']) {
        case 'request':
          if (
            positive(id) &&
            id > this.lastRequestId &&
            nonempty(op) &&
            Object.hasOwn(message, 'arg')
          ) {
            this.lastRequestId = id;
            void this.invoke(id, op, message['arg']);
            return;
          }
          break;
        case 'result':
          if (positive(id) && Object.hasOwn(message, 'value')) {
            const pending = this.take(id);
            if (pending) {
              pending.resolve(message['value']);
              return;
            }
          }
          break;
        case 'failure': {
          const error = message['error'];
          if (positive(id) && failure(error)) {
            const pending = this.take(id);
            if (pending) {
              pending.reject(new RpcError(error.message, error.outcome, error.code));
              return;
            }
          }
          break;
        }
        case 'event': {
          const seq = message['sequence'];
          if (
            positive(seq) &&
            seq === this.lastSequence + 1 &&
            nonempty(op) &&
            Object.hasOwn(message, 'arg') &&
            this.handlers.event
          ) {
            this.lastSequence = seq;
            void this.consumeEvent(op, message['arg']);
            return;
          }
          break;
        }
        case 'fault':
          if (nonempty(message['message'])) {
            this.fail(
              new RpcError(`Remote RPC fault: ${message['message']}`, 'unknown', 'TRANSPORT'),
              false,
            );
            return;
          }
          break;
      }
    }
    this.fail(
      new RpcError(
        'Invalid RPC envelope, version, epoch, ID, or event sequence',
        'unknown',
        'PROTOCOL',
      ),
    );
  };

  private async invoke(id: number, op: string, arg: unknown): Promise<void> {
    if (!this.handlers.request || this.incoming >= this.maxIncoming) {
      const error: Failure = this.handlers.request
        ? { message: 'RPC incoming limit exceeded', code: 'BACKPRESSURE', outcome: 'not-applied' }
        : {
            message: 'RPC requests are not supported',
            code: 'UNSUPPORTED',
            outcome: 'not-applied',
          };
      this.reply({ type: 'failure', id, error });
      return;
    }
    this.incoming++;
    try {
      let result: Payload;
      try {
        // Do not defer invocation: authorization must start in this message's dispatch turn.
        result = { type: 'result', id, value: await this.handlers.request(op, arg) };
      } catch (reason) {
        result = { type: 'failure', id, error: handlerFailure(reason) };
      }
      this.reply(result);
    } finally {
      this.incoming--;
    }
  }

  private reply(payload: Payload): void {
    if (this.closed) return;
    try {
      this.send(payload);
    } catch (cause) {
      this.fail(new RpcError('Could not post RPC reply', 'unknown', 'TRANSPORT', { cause }));
    }
  }

  private async consumeEvent(op: string, arg: unknown): Promise<void> {
    try {
      await Promise.resolve(this.handlers.event?.(op, arg));
    } catch (cause) {
      this.fail(
        new RpcError(`RPC event handler failed for ${op}`, 'unknown', 'PROTOCOL', { cause }),
      );
    }
  }
}
