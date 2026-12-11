import { addAbortListener } from 'node:events';
import { MessageChannel, type MessagePort } from 'node:worker_threads';
import { startTiming, type TimingSink } from '../core/metrics.js';
import { RpcError } from '../core/rpc.js';
import { connectRootPeer, type RuntimeHandlers, type RuntimePeer } from '../runtime/client.js';
import { agentWorkerEpoch, ROOT_BOOTSTRAP, type AgentWorkerIdentity } from '../runtime/protocol.js';
import { serveRuntime, type RuntimeBinding } from '../runtime/service.js';

export { connectRootPeer } from '../runtime/client.js';
export type { RuntimeBinding } from '../runtime/service.js';

export interface MainRootHooks {
  /** Mount the fixed view with input disabled. Activate ACK waits. Do not mount after signal abort. */
  bind(binding: RuntimeBinding, signal: AbortSignal): void | Promise<void>;
  /** Disable input synchronously, even if mounting is unfinished. Must not throw. */
  gate(): void;
  /** Stop/detach the view. Also called for a partially completed or failed bind. */
  cleanup(): void | Promise<void>;
  timing?: TimingSink;
}

export interface MainRootAttachment {
  gate: () => void;
  cleanup: () => Promise<void>;
  /** Local proof, including when cleanup is initiated by Manager's close RPC or transport fault. */
  readonly disposed: Promise<void>;
}

/** Owns the Host end of a dedicated port. No Pi operation is accepted before bootstrap. */
export function attachMainRoot(
  port: MessagePort,
  epoch: string,
  hooks: MainRootHooks,
  onFault: (error: Error) => void,
): MainRootAttachment {
  if (typeof epoch !== 'string' || !epoch) throw new Error('Invalid main Runtime epoch');
  let service: ReturnType<typeof serveRuntime> | undefined;
  let bound = false;
  let gated = false;
  let revoked = false;
  let faulted = false;
  let finished = false;
  let disposal: Promise<void> | undefined;
  const disposed = Promise.withResolvers<undefined>();
  void disposed.promise.catch(() => undefined);
  function gateView() {
    if (gated) return;
    gated = true;
    hooks.gate();
  }
  function gate() {
    revoked = true;
    try {
      gateView();
    } finally {
      service?.gate();
    }
  }
  function dispose(close = service?.close) {
    return (disposal ??= Promise.resolve()
      .then(async () => {
        try {
          gateView();
        } finally {
          await close?.();
        }
      })
      .then(
        () => {
          finished = true;
          disposed.resolve(undefined);
        },
        (error: unknown) => {
          disposed.reject(error);
          throw error;
        },
      ));
  }
  function cleanup() {
    try {
      gate();
    } catch (error) {
      // Still detach and dispose; a failed gate must not become a successful local proof.
      void dispose(async () => {
        await service?.close();
        throw error;
      }).catch(() => undefined);
    } finally {
      detachBootstrap();
      service?.disconnect();
      port.close();
      void dispose().catch(() => undefined);
    }
    return disposed.promise;
  }
  function fault(cause: unknown) {
    if (finished || faulted) return;
    faulted = true;
    void cleanup().catch(() => undefined);
    try {
      onFault(cause instanceof Error ? cause : new Error('Main Runtime fault', { cause }));
    } catch {
      // Diagnostics cannot prevent local disposal.
    }
  }
  const onClose = () => {
    fault(new RpcError('Root port closed before bootstrap', 'unknown', 'TRANSPORT'));
  };
  function detachBootstrap() {
    port.off('message', bootstrap);
    port.off('close', onClose);
    port.off('messageerror', fault);
    port.off('error', fault);
  }
  function bootstrap(frame: unknown) {
    const value = frame as { type?: unknown; epoch?: unknown; generation?: unknown } | null;
    if (
      value?.type !== ROOT_BOOTSTRAP ||
      value.epoch !== epoch ||
      typeof value.generation !== 'string' ||
      !value.generation
    ) {
      fault(new RpcError('Invalid root bootstrap epoch or generation', 'not-applied', 'IDENTITY'));
      return;
    }
    detachBootstrap();
    service = serveRuntime(
      port,
      { epoch, generation: value.generation },
      {
        async bindRoot(binding, signal) {
          bound = true;
          const finish = startTiming(hooks.timing, 'agent.bind');
          const cancelled = Promise.withResolvers<never>();
          const listener = addAbortListener(signal, () => {
            cancelled.reject(signal.reason);
          });
          try {
            // Cleanup must not wait for an interrupted UI mount to resolve.
            await Promise.race([
              cancelled.promise,
              Promise.resolve().then(() => {
                signal.throwIfAborted();
                return hooks.bind(binding, signal);
              }),
            ]);
          } catch (error) {
            gateView();
            throw error;
          } finally {
            listener[Symbol.dispose]();
            finish();
          }
        },
        unbind() {
          if (bound) return hooks.cleanup();
        },
        close: dispose,
        fault,
      },
    );
    if (revoked) service.gate();
  }
  port.on('message', bootstrap);
  port.on('close', onClose);
  port.on('messageerror', fault);
  port.on('error', fault);
  return { gate, cleanup, disposed: disposed.promise };
}

/** In-process compatibility wrapper. Production transfers a port instead. */
export function createMainRootRuntime(
  identity: AgentWorkerIdentity,
  handlers: RuntimeHandlers,
  hooks: MainRootHooks,
): { peer: RuntimePeer; gate(): void; cleanup(): Promise<void> } {
  agentWorkerEpoch(identity);
  const { port1, port2 } = new MessageChannel();
  const { gate, cleanup } = attachMainRoot(port2, identity.epoch, hooks, () => undefined);
  const peer = connectRootPeer(port1, identity, handlers, {
    ...(hooks.timing ? { timing: hooks.timing } : {}),
    localCleanup: cleanup,
  });
  return { peer, gate, cleanup };
}
