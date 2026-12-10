import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import threads from 'node:worker_threads';
import type { WorkerOptions } from 'node:worker_threads';
import { fixtureKey, gateMs, gateState, trackWorker } from './worker-gate.js';
import type { Gate } from './worker-gate.js';

const preload = import.meta.url;
const entryKey = `${fixtureKey}:entry`;
if (threads.isMainThread) {
  const Worker = threads.Worker;
  // Only this isolated test process replaces the constructor; production still uses node:worker_threads.
  threads.Worker = class extends Worker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      const path = filename instanceof URL ? fileURLToPath(filename) : filename;
      const layer = path.endsWith('/runtime/entry.js')
        ? 'runtime'
        : path.endsWith('/storage/worker.js')
          ? 'storage'
          : undefined;
      threads.setEnvironmentData(entryKey, layer);
      try {
        const execArgv = options?.execArgv ?? [];
        super(
          filename,
          layer && !execArgv.includes(preload)
            ? {
                ...options,
                execArgv: [...execArgv, '--import', preload],
              }
            : options,
        );
        if (layer) trackWorker(this, layer);
      } finally {
        threads.setEnvironmentData(entryKey, undefined);
      }
    }
  };
  syncBuiltinESMExports();
} else {
  const layer: unknown = threads.getEnvironmentData(entryKey);
  const gates = ((threads.getEnvironmentData(fixtureKey) as Gate[] | undefined) ?? []).filter(
    (gate) => typeof layer === 'string' && gate.kind.startsWith(`${layer}-`),
  );
  const openPaths = new Map<number, string>();
  const measuredReads = new Map<number, Gate>();
  const pathOf = (value: unknown): string | undefined =>
    typeof value === 'number'
      ? openPaths.get(value)
      : typeof value === 'string'
        ? value
        : value instanceof URL
          ? fileURLToPath(value)
          : Buffer.isBuffer(value)
            ? value.toString()
            : undefined;

  function pause(kind: Gate['kind'], path?: string, requestedBytes = 0): Gate | undefined {
    for (const gate of gates) {
      const { kind: target, path: targetPath, words } = gate;
      if (target !== kind || targetPath !== path || Atomics.load(words, 0) !== gateState.armed)
        continue;
      const start = performance.now();
      // Each file operation has a single owning Worker. Publish metadata before the entered flag.
      Atomics.store(words, 3, threads.threadId);
      Atomics.store(words, 4, requestedBytes);
      if (Atomics.compareExchange(words, 0, gateState.armed, gateState.entered) !== gateState.armed)
        continue;
      Atomics.wait(words, 1, 0, gateMs);
      Atomics.store(words, 2, Math.round(performance.now() - start));
      Atomics.store(words, 0, gateState.finished);
      return gate;
    }
    return undefined;
  }

  if (gates.some((gate) => gate.path !== undefined)) {
    // Locked-session validation reads an opened descriptor, not a pathname.
    fs.openSync = new Proxy(fs.openSync, {
      apply(target, receiver: unknown, args: unknown[]) {
        const fd = Reflect.apply(target, receiver, args) as number;
        const path = pathOf(args[0]);
        if (path !== undefined && gates.some((gate) => gate.path === path)) openPaths.set(fd, path);
        return fd;
      },
    });
    fs.closeSync = new Proxy(fs.closeSync, {
      apply(target, receiver: unknown, [fd]: [number]) {
        openPaths.delete(fd);
        measuredReads.delete(fd);
        Reflect.apply(target, receiver, [fd]);
      },
    });
    if (gates.some((gate) => gate.kind === 'runtime-read'))
      fs.readFileSync = new Proxy(fs.readFileSync, {
        apply(target, receiver: unknown, args: unknown[]) {
          pause('runtime-read', pathOf(args[0]));
          return Reflect.apply(target, receiver, args) as unknown;
        },
      });
    if (gates.some((gate) => gate.kind === 'runtime-append'))
      fs.appendFileSync = new Proxy(fs.appendFileSync, {
        apply(target, receiver: unknown, args: unknown[]) {
          pause('runtime-append', pathOf(args[0]));
          return Reflect.apply(target, receiver, args) as unknown;
        },
      });
    if (gates.some((gate) => gate.kind === 'storage-read'))
      fs.readSync = new Proxy(fs.readSync, {
        apply(target, receiver: unknown, args: unknown[]) {
          const fd = args[0] as number;
          const length = args[3];
          // readStableHistory's positional Buffer overload, with the first call at byte zero.
          if (args[4] === 0 && typeof length === 'number') {
            const gate = pause('storage-read', pathOf(fd), length);
            if (gate) measuredReads.set(fd, gate);
          }
          const bytes = Reflect.apply(target, receiver, args) as number;
          const gate = measuredReads.get(fd);
          if (gate) Atomics.add(gate.words, 5, bytes);
          return bytes;
        },
      });
    syncBuiltinESMExports();
  }
  if (gates.some((gate) => gate.kind === 'storage-commit')) {
    const { DatabaseSync } = await import('node:sqlite');
    const prototype = DatabaseSync.prototype;
    // eslint-disable-next-line @typescript-eslint/unbound-method -- the Proxy preserves the receiver.
    prototype.exec = new Proxy(prototype.exec, {
      apply(target, receiver: unknown, [sql]: [string]) {
        if (sql.trim().toUpperCase().replace(/;$/u, '') === 'COMMIT') pause('storage-commit');
        Reflect.apply(target, receiver, [sql]);
      },
    });
  }
}
