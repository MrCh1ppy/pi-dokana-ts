import { setEnvironmentData } from 'node:worker_threads';
import type { Worker } from 'node:worker_threads';

export const gateMs = 450;
export const fixtureKey = 'dokana:test:sync-worker-gates';
export const gateState = { idle: 0, armed: 1, entered: 2, finished: 3 } as const;
export interface Gate {
  kind: 'storage-commit' | 'storage-read' | 'runtime-read' | 'runtime-append';
  path?: string;
  words: Int32Array<SharedArrayBuffer>;
}

export function installGates(...targets: Omit<Gate, 'words'>[]): Gate[] {
  const gates = targets.map((target) => ({
    ...target,
    words: new Int32Array(new SharedArrayBuffer(6 * Int32Array.BYTES_PER_ELEMENT)),
  }));
  setEnvironmentData(fixtureKey, gates);
  return gates;
}

export function arm(gate: Gate): void {
  // Word 0: live state; word 1: private wait address; words 2/3: elapsed time and thread ID.
  // For storage-read, words 4/5 record the first requested read length and total bytes read.
  Atomics.store(gate.words, 0, gateState.armed);
}

export function state(gate: Gate): number {
  return Atomics.load(gate.words, 0);
}

// Main-thread registry in the isolated subprocess only.
type Layer = 'runtime' | 'storage';
const live = new Map<Worker, Layer>();

export function trackWorker(worker: Worker, layer: Layer): void {
  live.set(worker, layer);
  worker.once('exit', () => {
    live.delete(worker);
  });
}

export function activeWorkerCount(): number {
  return live.size;
}

export async function workerHeaps() {
  const heaps = await Promise.all(
    [...live].map(async ([worker, layer]) => {
      const { threadId } = worker;
      try {
        const values = await worker.getHeapStatistics();
        return {
          threadId,
          layer,
          usedHeap: values.used_heap_size,
          totalHeap: values.total_heap_size,
        };
      } catch (error) {
        // A completed Agent can retire between sampling the registry and requesting its heap.
        if (error instanceof Error && 'code' in error && error.code === 'ERR_WORKER_NOT_RUNNING')
          return undefined;
        throw error;
      }
    }),
  );
  return heaps.filter((entry) => entry !== undefined);
}
