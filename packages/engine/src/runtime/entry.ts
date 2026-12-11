import { parentPort, workerData } from 'node:worker_threads';
import type { AgentWorkerIdentity } from './protocol.js';
import { serveRuntime } from './service.js';

if (!parentPort) throw new Error('Missing Agent Worker port');
serveRuntime(parentPort, workerData as AgentWorkerIdentity, {
  fault(cause) {
    setImmediate(() => {
      throw cause instanceof Error ? cause : new Error('Agent Worker fault', { cause });
    });
  },
});
