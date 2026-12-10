import { parentPort, workerData } from 'node:worker_threads';
import { sessionId } from '../core/engine.js';
import { RpcError, RpcPeer } from '../core/rpc.js';
import { openLockedSession, type LockedSession } from '../pi/locked-session.js';
import { openWorkerSession, validateWorkerRole } from '../pi/worker-session.js';
import { agentWorkerEpoch } from './protocol.js';
import type {
  AgentActivation,
  AgentPrepare,
  AgentPrepared,
  AgentWorkerIdentity,
} from './protocol.js';

if (!parentPort) throw new Error('Missing Agent Worker port');
const port = parentPort;
const abortOpening = new AbortController();
let prepared: AgentPrepare | undefined;
let locked: LockedSession | undefined;
let session: Awaited<ReturnType<typeof openWorkerSession>> | undefined;
let opening: Promise<void> | undefined;
let closing: Promise<void> | undefined;

function reject(message: string, code = 'STATE'): never {
  throw new RpcError(message, 'not-applied', code);
}

function fault(cause: unknown) {
  // Session integrity failures must close this peer; no subsequent ACKs or events are valid.
  peer.close();
  setImmediate(() => {
    throw cause instanceof Error ? cause : new Error('Agent Worker fault', { cause });
  });
}

function close() {
  closing ??= (async () => {
    abortOpening.abort();
    try {
      await opening?.catch(() => undefined);
      await session?.close();
    } finally {
      locked?.close();
    }
  })();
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
  if (parent === undefined && id !== locked.point().pi)
    reject('Root address must match its Pi history', 'IDENTITY');
  opening = openWorkerSession({
    locked,
    agentDir: prepared.agentDir,
    role: prepared.role,
    ...(prepared.defaultModel ? { defaultModel: prepared.defaultModel } : {}),
    id,
    ...(parent ? { parent } : {}),
    signal: abortOpening.signal,
    event: (event) => {
      peer.emit('agent', event);
    },
    tool: (call) => peer.call('tool', call),
    fault,
  }).then((result) => {
    session = result;
  });
  return opening;
}

function request(op: string, arg: unknown): unknown {
  if (op === 'close') return close();
  if (closing) reject('Agent Worker closing');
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
      if (!session) reject('Agent Worker not activated');
      session.admit(arg);
      return undefined;
    case 'steer':
      if (!session) reject('Agent Worker not activated');
      session.steer(arg);
      return undefined;
    case 'abort':
      if (!session) reject('Agent Worker not activated');
      session.abort();
      return undefined;
    default:
      return reject(`Unsupported Agent Worker operation: ${op}`, 'UNSUPPORTED');
  }
}

const peer = new RpcPeer(port, agentWorkerEpoch(workerData as AgentWorkerIdentity), {
  request,
  fault,
});
