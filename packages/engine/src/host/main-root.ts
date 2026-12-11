import { addAbortListener } from 'node:events';
import { MessageChannel } from 'node:worker_threads';
import type { TimingSink } from '../core/metrics.js';
import { PortRuntimePeer, type RuntimeHandlers, type RuntimePeer } from '../runtime/client.js';
import { agentWorkerEpoch, type AgentWorkerIdentity } from '../runtime/protocol.js';
import { serveRuntime, type RuntimeBinding } from '../runtime/service.js';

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

/** Manager supplies the real RPC identity; the root address arrives through activate. */
export function createMainRootRuntime(
  identity: AgentWorkerIdentity,
  handlers: RuntimeHandlers,
  hooks: MainRootHooks,
): { peer: RuntimePeer; gate(): void; cleanup(): Promise<void> } {
  const identitySnapshot = { ...identity };
  agentWorkerEpoch(identitySnapshot);
  const { port1, port2 } = new MessageChannel();
  let bound = false;
  let gated = false;
  let cleaning: Promise<void> | undefined;
  function gateView() {
    if (gated) return;
    gated = true;
    hooks.gate();
  }
  function disconnect() {
    service.disconnect();
    port1.close();
    port2.close();
  }
  function gate() {
    try {
      gateView();
    } finally {
      service.gate();
    }
  }
  function cleanup() {
    // Preserve the actual in-process disposal result. A broken channel proves no thread exit.
    return (cleaning ??= Promise.resolve().then(async () => {
      try {
        gate();
      } finally {
        disconnect();
        await service.close();
      }
    }));
  }
  const service = serveRuntime(port2, identitySnapshot, {
    async bindRoot(binding, signal) {
      bound = true;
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
      }
    },
    unbind() {
      if (bound) return hooks.cleanup();
    },
    fault() {
      try {
        gate();
      } finally {
        disconnect();
        void cleanup().catch(() => undefined); // peer.close/Host cleanup observes the same result.
      }
    },
  });
  const peer = new PortRuntimePeer(
    port1,
    identitySnapshot,
    handlers,
    async (requestClose) => {
      try {
        gateView();
        await requestClose().catch(() => undefined);
      } finally {
        // Use the actual local close/invalidation result even when the ACK was lost.
        await cleanup();
      }
    },
    hooks.timing,
  );
  return { peer, gate, cleanup };
}
