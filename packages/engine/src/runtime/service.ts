import type { MessagePort } from 'node:worker_threads';
import { sessionId } from '../core/engine.js';
import { RpcError, RpcPeer } from '../core/rpc.js';
import { openLockedSession, type LockedSession } from '../pi/locked-session.js';
import { openRuntimeSession, validateWorkerRole } from '../pi/worker-session.js';
import { agentWorkerEpoch } from './protocol.js';
import type {
  AgentActivation,
  AgentPrepare,
  AgentPrepared,
  AgentWorkerIdentity,
} from './protocol.js';

type Session = Awaited<ReturnType<typeof openRuntimeSession>>;

export interface RuntimeBinding extends AgentWorkerIdentity {
  readonly id: AgentActivation['id'];
  readonly runtime: Session['runtime'];
}

export function serveRuntime(
  port: MessagePort,
  identity: AgentWorkerIdentity,
  hooks: {
    bindRoot?(binding: RuntimeBinding, signal: AbortSignal): void | Promise<void>;
    unbind?(): void | Promise<void>;
    close?(dispose: () => Promise<void>): Promise<void>;
    fault(cause: unknown): void;
  },
) {
  const abortOpening = new AbortController();
  let prepared: AgentPrepare | undefined;
  let locked: LockedSession | undefined;
  let session: Session | undefined;
  let opening: Promise<void> | undefined;
  let closing: Promise<void> | undefined;
  let active = false;
  let faulted = false;
  let gated = false;

  function reject(message: string, code = 'STATE'): never {
    throw new RpcError(message, 'not-applied', code);
  }

  function fault(cause: unknown) {
    // Session integrity failures must close this peer; no subsequent ACKs or events are valid.
    if (faulted) return;
    faulted = true;
    peer.close();
    hooks.fault(cause);
  }

  function gate() {
    if (gated) return;
    gated = true;
    abortOpening.abort(new RpcError('Runtime is gated', 'not-applied', 'CLOSED'));
    session?.gate();
  }

  function close() {
    closing ??= Promise.resolve().then(async () => {
      abortOpening.abort(new RpcError('Runtime is closing', 'not-applied', 'CLOSED'));
      try {
        try {
          await opening?.catch(() => undefined);
          await hooks.unbind?.();
        } finally {
          await session?.close();
        }
      } finally {
        locked?.close();
      }
    });
    return closing;
  }

  function prepare(value: unknown): AgentPrepared {
    if (locked) reject('Agent Worker already prepared');
    const arg = value as Partial<AgentPrepare> | null;
    if (
      !arg ||
      (arg.mode !== 'new' && arg.mode !== 'existing') ||
      !arg.role ||
      typeof arg.workspace !== 'string' ||
      typeof arg.file !== 'string' ||
      typeof arg.agentDir !== 'string'
    )
      reject('Invalid Agent Worker prepare options', 'INPUT');
    validateWorkerRole(arg.role);
    locked = openLockedSession(arg.workspace, arg.file, arg.mode, arg.leaf);
    prepared = arg as AgentPrepare;
    return { ...locked.point(), branch: locked.branch };
  }

  function activate(arg: AgentActivation) {
    if (!locked || !prepared || opening) reject('Agent Worker cannot activate');
    const id = sessionId(arg.id);
    const parent = arg.parent === undefined ? undefined : sessionId(arg.parent);
    if (parent !== undefined && hooks.bindRoot)
      reject('Main Runtime only accepts a root', 'IDENTITY');
    if (parent === undefined && id !== locked.point().pi)
      reject('Root address must match its Pi history', 'IDENTITY');
    opening = openRuntimeSession({
      locked,
      agentDir: prepared.agentDir,
      role: prepared.role,
      ...(prepared.defaultModel ? { defaultModel: prepared.defaultModel } : {}),
      id,
      ...(parent ? { parent } : {}),
      signal: abortOpening.signal,
      event: (event) => {
        if (!faulted) peer.emit('agent', event);
      },
      tool: (call) => peer.call('tool', call),
      fault,
    }).then(async (result) => {
      session = result;
      const { signal } = abortOpening;
      signal.throwIfAborted();
      await hooks.bindRoot?.(
        { epoch: identity.epoch, generation: identity.generation, id, runtime: result.runtime },
        signal,
      );
      signal.throwIfAborted();
      active = true;
    });
    return opening;
  }

  function request(op: string, arg: unknown): unknown {
    if (op === 'close') return hooks.close ? hooks.close(close) : close();
    if (closing || abortOpening.signal.aborted) reject('Agent Worker closing', 'CLOSED');
    switch (op) {
      case 'prepare':
        return prepare(arg);
      case 'activate':
        return activate(arg as AgentActivation);
      case 'position': {
        if (!locked) reject('Agent Worker not prepared');
        try {
          return locked.point();
        } catch (error) {
          fault(error);
          throw error;
        }
      }
      case 'admit':
        if (!session || !active) reject('Agent Worker not activated');
        session.admit(arg);
        return undefined;
      case 'steer':
        if (!session || !active) reject('Agent Worker not activated');
        session.steer(arg);
        return undefined;
      case 'abort':
        if (!session || !active) reject('Agent Worker not activated');
        session.abort();
        return undefined;
      default:
        return reject(`Unsupported Agent Worker operation: ${op}`, 'UNSUPPORTED');
    }
  }

  const peer = new RpcPeer(port, agentWorkerEpoch(identity), {
    request,
    fault,
  });
  return {
    gate,
    close,
    disconnect() {
      faulted = true;
      peer.close();
    },
  };
}
