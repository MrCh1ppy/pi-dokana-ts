import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';
import threads from 'node:worker_threads';
import type { WorkerOptions } from 'node:worker_threads';
import {
  evidence,
  fixtureKey,
  gateMs,
  gateState,
  mark,
  state,
  trackWorker,
} from './worker-gate.js';
import type { Gate } from './worker-gate.js';

const preload = import.meta.url;
const entryKey = `${fixtureKey}:entry`;
const layer = threads.isMainThread
  ? 'root'
  : (threads.getEnvironmentData(entryKey) as string | undefined);
const gates = (): Gate[] => (threads.getEnvironmentData(fixtureKey) as Gate[] | undefined) ?? [];

if (layer === 'root' || layer === 'manager') {
  const Worker = threads.Worker;
  // Manager itself constructs Agent Workers with an empty execArgv. Instrument that constructor too.
  threads.Worker = class extends Worker {
    constructor(filename: string | URL, options?: WorkerOptions) {
      const path = filename instanceof URL ? fileURLToPath(filename) : filename;
      const child = path.endsWith('/runtime/entry.js')
        ? 'runtime'
        : path.endsWith('/storage/worker.js')
          ? 'storage'
          : path.endsWith('/manager/entry.js')
            ? 'manager'
            : undefined;
      threads.setEnvironmentData(entryKey, child);
      try {
        const execArgv = options?.execArgv ?? [];
        super(
          filename,
          child && !execArgv.includes(preload)
            ? { ...options, execArgv: [...execArgv, '--import', preload] }
            : options,
        );
        if (child) trackWorker(this, child);
      } finally {
        threads.setEnvironmentData(entryKey, layer === 'root' ? undefined : layer);
      }
    }
  };
  syncBuiltinESMExports();
}

function pause(kind: Gate['kind'], path?: string, requestedBytes = 0): Gate | undefined {
  for (const gate of gates()) {
    const { kind: target, path: targetPath, words } = gate;
    if (
      target !== kind ||
      (targetPath !== undefined && targetPath !== path) ||
      state(gate) !== gateState.armed
    )
      continue;
    Atomics.store(words, 3, threads.threadId);
    Atomics.store(words, 4, requestedBytes);
    mark(gate, evidence.start);
    assertSingleOwner(gate);
    Atomics.notify(words, 0);
    Atomics.wait(words, 1, 0, gateMs);
    mark(gate, evidence.end);
    Atomics.store(
      words,
      2,
      Number(
        (Atomics.load(gate.times, evidence.end) - Atomics.load(gate.times, evidence.start)) /
          1_000_000n,
      ),
    );
    Atomics.store(words, 0, gateState.finished);
    Atomics.notify(words, 0);
    return gate;
  }
  return undefined;
}

function assertSingleOwner(gate: Gate) {
  if (
    Atomics.compareExchange(gate.words, 0, gateState.armed, gateState.entered) !== gateState.armed
  )
    throw new Error('Multiple fixture owners selected the same gate');
}

if (layer === 'root' || layer === 'runtime') {
  fs.appendFileSync = new Proxy(fs.appendFileSync, {
    apply(target, receiver: unknown, args: unknown[]) {
      if (typeof args[0] === 'string')
        pause(layer === 'root' ? 'root-append' : 'runtime-append', args[0]);
      return Reflect.apply(target, receiver, args) as unknown;
    },
  });
  syncBuiltinESMExports();
}

if (layer === 'manager' || layer === 'runtime') {
  // Record the actual serialized production event in the thread that emits it. A Host-side
  // subscription cannot observe an event until the root's synchronous wait has returned.
  const prototype = threads.MessagePort.prototype;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the Proxy preserves the receiver.
  prototype.postMessage = new Proxy(prototype.postMessage, {
    apply(target, receiver: unknown, args: unknown[]) {
      Reflect.apply(target, receiver, args);
      const gate = gates().find(
        (item) => item.kind === 'root-append' && state(item) === gateState.entered,
      );
      if (!gate) return;
      const frame = args[0] as
        | {
            type?: string;
            op?: string;
            arg?: { type?: string; text?: string; delta?: string; outcome?: string };
          }
        | undefined;
      if (frame?.type !== 'event') return;
      if (
        layer === 'runtime' &&
        frame.op === 'agent' &&
        frame.arg?.type === 'text' &&
        frame.arg.delta?.includes('B progress')
      )
        mark(gate, evidence.agentText);
      if (
        layer === 'manager' &&
        frame.op === 'event' &&
        frame.arg?.type === 'text' &&
        frame.arg.text?.includes('B progress')
      )
        mark(gate, evidence.managerText);
      if (
        layer === 'manager' &&
        frame.op === 'event' &&
        frame.arg?.type === 'run_end' &&
        frame.arg.outcome === 'failed'
      )
        mark(gate, evidence.managerEnd);
    },
  });
}

if (layer === 'storage') {
  const openPaths = new Map<number, string>();
  const measuredReads = new Map<number, Gate>();
  fs.openSync = new Proxy(fs.openSync, {
    apply(target, receiver: unknown, args: unknown[]) {
      const fd = Reflect.apply(target, receiver, args) as number;
      if (typeof args[0] === 'string' && gates().some((gate) => gate.path === args[0]))
        openPaths.set(fd, args[0]);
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
  fs.readSync = new Proxy(fs.readSync, {
    apply(target, receiver: unknown, args: unknown[]) {
      const fd = args[0] as number;
      const path = openPaths.get(fd);
      const length = args[3];
      if (path && args[4] === 0 && typeof length === 'number') {
        const gate = pause('storage-read', path, length);
        if (gate) measuredReads.set(fd, gate);
      }
      const bytes = Reflect.apply(target, receiver, args) as number;
      const gate = measuredReads.get(fd);
      if (gate) Atomics.add(gate.words, 5, bytes);
      return bytes;
    },
  });
  syncBuiltinESMExports();

  const { DatabaseSync } = await import('node:sqlite');
  const prototype = DatabaseSync.prototype;
  // eslint-disable-next-line @typescript-eslint/unbound-method -- the Proxy preserves the receiver.
  prototype.exec = new Proxy(prototype.exec, {
    apply(target, receiver: unknown, [sql]: [string]) {
      const commit = sql.trim().toUpperCase().replace(/;$/u, '') === 'COMMIT';
      if (commit) pause('storage-commit');
      Reflect.apply(target, receiver, [sql]);
      const gate =
        commit &&
        gates().find((item) => item.kind === 'root-append' && state(item) === gateState.entered);
      if (gate) mark(gate, evidence.storageCommit);
    },
  });
}
