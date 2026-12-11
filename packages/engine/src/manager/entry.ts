import { isMainThread, MessagePort, workerData } from 'node:worker_threads';
import { messageId, sessionId } from '../core/engine.js';
import { RpcError, RpcPeer } from '../core/rpc.js';
import { AgentWorkerClient, connectRootPeer } from '../runtime/client.js';
import { StorageClient, type StorageReleaseTicket } from '../storage/client.js';
import type { ManagerReady, ManagerWorkerData } from './client.js';
import { startManager } from './manager.js';

if (isMainThread) throw new Error('Manager entry must run in a Worker');
const {
  options,
  timing: reportTiming,
  transferList,
} = workerData as Omit<ManagerWorkerData, 'transferList'> & { transferList: unknown };
if (
  !Array.isArray(transferList) ||
  transferList.length !== 3 ||
  !transferList.every((port) => port instanceof MessagePort) ||
  new Set(transferList).size !== 3
)
  throw new Error('Manager requires three distinct transferred ports');
const [control, businessPort, rootPort] = transferList as ManagerWorkerData['transferList'];
const { epoch, profiles, ...config } = options;

const timing = reportTiming
  ? (name: string, duration: number) => {
      peer.emit('timing', [name, duration]);
    }
  : undefined;
let startupTicket: StorageReleaseTicket | undefined;
const peer: RpcPeer = new RpcPeer(control, epoch, {
  async request(op, arg) {
    if (op === 'ready' && arg === undefined) {
      const { root, branch } = await opened;
      return { root, branch, engineEpoch: epoch } satisfies ManagerReady;
    }
    if (op === 'close' && Array.isArray(arg) && !arg.length) {
      const manager = await opened.catch((error: unknown) => {
        if (startupTicket === undefined) throw error;
      });
      return manager ? manager.close() : startupTicket;
    }
    if (!Array.isArray(arg) || !arg.every((value: unknown) => typeof value === 'string'))
      throw invalid();
    const args = arg;
    const [id, value, text] = args;
    const manager = await opened;
    switch (op) {
      case 'inspect':
        if (!args.length) return manager.inspect();
        break;
      case 'interrupt':
        if (args.length === 1 && id !== undefined) return manager.interrupt(sessionId(id));
        break;
      case 'submit':
      case 'prompt':
        if (args.length === 2 && id !== undefined && value !== undefined)
          return manager[op](sessionId(id), value);
        break;
      case 'steer':
        if (args.length === 3 && id !== undefined && value !== undefined && text !== undefined)
          return manager.steer(sessionId(id), value, text);
        break;
      case 'decide':
        if (
          args.length === 3 &&
          id !== undefined &&
          (value === 'retry' || value === 'abandon') &&
          text !== undefined
        )
          return manager.decide(messageId(id), value, text);
    }
    throw invalid();
  },
  fault() {
    // An orphan may quiesce, but cannot use its own ticket to release the writer.
    void opened.then((manager) => manager.close()).catch(() => undefined);
  },
});
const opened = startManager(
  {
    ...config,
    profile(name) {
      const role = profiles.find((profile) => profile.name === name);
      if (!role) throw new RpcError('Unknown trusted profile', 'not-applied', 'DENIED');
      return role;
    },
  },
  {
    storage(managerEpoch, change, fault) {
      const storage = new StorageClient(businessPort, managerEpoch, change, fault, timing);
      return Object.assign(storage, {
        async close() {
          return (startupTicket = await storage.prepareRelease());
        },
      });
    },
    root: (managerEpoch, handlers, generation) =>
      connectRootPeer(
        rootPort,
        { epoch: managerEpoch, generation },
        handlers,
        timing ? { timing } : {},
      ),
    runtime: (managerEpoch, handlers, generation) =>
      new AgentWorkerClient(managerEpoch, handlers, generation, timing ? { timing } : {}),
  },
  epoch,
  (event) => {
    peer.emit('event', event);
  },
);
// `ready` reports startup errors over RPC, not by letting the thread exit.
void opened.catch(() => undefined);

function invalid() {
  return new RpcError('Invalid Manager request', 'not-applied', 'PROTOCOL');
}
