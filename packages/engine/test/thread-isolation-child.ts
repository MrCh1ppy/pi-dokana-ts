import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, open, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker } from 'node:worker_threads';
import type { DokanaEvent, RoleSpec } from '@dokana/engine';
import { startDokanaHost } from '@dokana/engine/host';
import {
  arm,
  evidence,
  gateState,
  installGates,
  state,
  workerHeaps,
  type Gate,
} from './fixtures/worker-gate.js';

const A = 'A progress 尾🙂';
const mail = 'B confirmed prefix mail';
const noop = () => undefined;
const digest = (value: Buffer) => createHash('sha256').update(value).digest('hex');

async function waitFor(condition: () => boolean | Promise<boolean>, what: string) {
  const end = performance.now() + 4_000;
  do {
    if (await condition()) return;
    await delay(4);
  } while (performance.now() < end);
  assert.fail(`Timed out waiting for ${what}`);
}

function role(name: string, spawnProfiles: string[] = []): RoleSpec {
  return {
    name,
    prompt: `fixture-role:${name}`,
    model: { provider: 'local', id: 'mock' },
    tools: name === 'A' ? [] : ['ls'],
    capabilities: {
      spawnProfiles,
      sendMessageTo: name === 'B' ? ['parent'] : [],
      stopChildren: false,
    },
  };
}

async function readSpan(file: string, from: number, length: number) {
  const fd = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(length);
    assert.equal((await fd.read(bytes, 0, length, from)).bytesRead, length);
    return bytes;
  } finally {
    await fd.close();
  }
}

async function leafAt(file: string, eof: number) {
  const size = Math.min(2048, eof);
  const tail = await readSpan(file, eof - size, size);
  assert.equal(tail.at(-1), 0x0a);
  const record = tail.toString('utf8').split('\n').at(-2);
  assert.ok(record);
  const item = JSON.parse(record) as { id?: unknown };
  assert.equal(typeof item.id, 'string');
  return item.id;
}

async function scenario(t: TestContext, kind: Gate['kind']) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dokana-host-isolation-')));
  const file = join(dir, 'root.jsonl');
  const root = 'isolation-root';
  const entries = kind === 'storage-read' ? 20_000 : 1;
  const timestamp = '2026-01-01T00:00:00.000Z';
  const history = Buffer.from(
    [
      JSON.stringify({ type: 'session', version: 3, id: root, cwd: dir, timestamp }),
      ...Array.from({ length: entries }, (_, i) =>
        JSON.stringify({
          type: 'custom',
          customType: 'fixture',
          data: i === entries - 1 ? '中🙂'.repeat(120) : 'x'.repeat(240),
          id: `record-${String(i)}`,
          parentId: i ? `record-${String(i - 1)}` : null,
          timestamp,
        }),
      ),
      '',
    ].join('\n'),
  );
  await writeFile(file, history);
  const [gate] = installGates({
    kind,
    ...(kind === 'root-append' || kind === 'storage-read' ? { path: file } : {}),
  });
  assert.ok(gate);
  const control = new Int32Array(new SharedArrayBuffer(6 * Int32Array.BYTES_PER_ELEMENT));
  function release(index: number) {
    Atomics.store(control, index + 3, 1);
    Atomics.notify(control, index + 3);
  }
  const model = new Worker(new URL('./fixtures/isolation-model.js', import.meta.url), {
    workerData: { dir, root, gate, control },
    execArgv: [],
  });
  const fail = Promise.withResolvers<never>();
  void fail.promise.catch(noop);
  model.on('error', fail.reject);
  const ready = Promise.withResolvers<undefined>();
  model.on('message', (msg: { ready?: boolean; error?: string }) => {
    if (msg.error) fail.reject(new Error(msg.error));
    if (msg.ready) ready.resolve(undefined);
  });
  const ticks: bigint[] = [];
  const ticker = setInterval(() => ticks.push(process.hrtime.bigint()), 10);
  let host: ReturnType<typeof startDokanaHost> | undefined;
  t.after(async () => {
    clearInterval(ticker);
    try {
      for (let i = 0; i < 3; i++) release(i);
      await host?.close();
    } finally {
      await model.terminate();
      await rm(dir, { recursive: true, force: true });
    }
  });
  return Promise.race([
    fail.promise,
    (async () => {
      await ready.promise;
      const profiles = kind === 'storage-commit' || kind === 'runtime-append' ? ['B', 'C'] : ['B'];
      const events: DokanaEvent[] = [];
      const running = startDokanaHost(
        {
          workspace: dir,
          state: join(dir, 'state'),
          agentDir: dir,
          sessionDir: join(dir, 'sessions'),
          sessionFile: file,
          entry: role('A', profiles),
          profiles: profiles.map((name) => role(name)),
        },
        {
          bind: noop,
          gate: noop,
          cleanup: noop,
          onEvent(event) {
            events.push(event);
          },
          onFatal({ error }) {
            fail.reject(error);
          },
        },
      );
      host = running;
      const { root: id } = await running.ready;
      assert.equal(id, root);
      const engine = running.client;
      await engine.prompt(id, 'start fixture');
      await waitFor(
        () =>
          [0, 1, ...(profiles.includes('C') ? [2] : [])].every(
            (i) => Atomics.load(control, i) === 1,
          ),
        'held HTTP model requests',
      );
      const actors = new Map<string, string>();
      await waitFor(async () => {
        const view = await engine.inspect();
        return profiles.every((name) => {
          const actor = view.sessions.find((row) => row.profile === name);
          if (
            !actor ||
            !view.messages.some((row) => row.to === actor.id && row.state === 'context')
          )
            return false;
          actors.set(name, actor.id);
          return true;
        });
      }, 'durable child context ACK');
      const before = (await stat(file)).size;
      const oldLeaf = await leafAt(file, before);
      const prefixHash =
        kind === 'storage-read' ? digest(await readSpan(file, 0, before)) : undefined;
      return {
        gate,
        prefixHash,
        entries,
        oldLeaf,
        before,
        file,
        id,
        engine,
        events,
        actors,
        release,
        ticks,
        modelThread: model.threadId,
        fail,
      };
    })(),
  ]);
}

type Scenario = Awaited<ReturnType<typeof scenario>>;
function text(s: Scenario, id: string | undefined, needle: string) {
  return s.events.some(
    (event) => event.type === 'text' && event.sessionId === id && event.text.includes(needle),
  );
}

async function entered(gate: Gate) {
  await waitFor(() => state(gate) >= gateState.entered, `${gate.kind} entry`);
  assert.equal(state(gate), gateState.entered, `${gate.kind} finished before overlap was observed`);
}

function report(t: TestContext, s: Scenario, extra: object = {}) {
  const { gate } = s;
  const start = Atomics.load(gate.times, evidence.start);
  const end = Atomics.load(gate.times, evidence.end);
  const elapsed = Number(end - start) / 1e6;
  assert.ok(elapsed >= 445, `expected a 450ms synchronous pause, got ${String(elapsed)}`);
  const thread = Atomics.load(gate.words, 3);
  const ticks = s.ticks.filter((tick) => tick > start && tick < end).length;
  assert.equal(thread === 0, gate.kind === 'root-append');
  if (thread === 0) assert.equal(ticks, 0);
  else assert.ok(ticks >= 3, 'main timer did not tick while the worker was blocked');
  assert.notEqual(s.modelThread, 0);
  assert.notEqual(s.modelThread, thread);
  t.diagnostic(JSON.stringify({ elapsed, thread, ticks, model: s.modelThread, ...extra }));
}

await test('A8: real root append blocks main while Agent B, Manager and SQLite commit in their own threads', async (t) => {
  const s = await scenario(t, 'root-append');
  await Promise.race([
    s.fail.promise,
    (async () => {
      arm(s.gate);
      s.release(0);
      const b = s.actors.get('B');
      await waitFor(
        () =>
          s.events.some(
            (event) =>
              event.type === 'run_end' && event.sessionId === b && event.outcome === 'failed',
          ),
        'B durable failed settlement',
      );
      const start = Atomics.load(s.gate.times, evidence.start);
      const end = Atomics.load(s.gate.times, evidence.end);
      const points = [
        evidence.agentText,
        evidence.managerText,
        evidence.storageCommit,
        evidence.managerEnd,
      ];
      const times = points.map((index) => Atomics.load(s.gate.times, index));
      const threads = points.map((index) => Atomics.load(s.gate.threads, index));
      for (const [i, when] of times.entries())
        assert.ok(
          when > start && when < end,
          `worker evidence slot ${String(points[i])} outside root gate: ${String(when)}`,
        );
      assert.equal(new Set(threads).size, 3);
      assert.ok(threads.every((id) => id > 0));
      assert.equal(threads[1], threads[3]);
      assert.ok(
        (times[2] ?? end) < (times[3] ?? start),
        'Manager must publish settlement after commit',
      );
      report(t, s, {
        workerThreads: threads,
        elapsedAtMs: times.map((when) => Number(when - start) / 1e6),
      });
    })(),
  ]);
});

async function rootAppend(s: Scenario) {
  let grown = 0;
  await waitFor(async () => {
    assert.equal(state(s.gate), gateState.entered, 'root append missed gated overlap');
    const size = (await stat(s.file)).size;
    if (size <= s.before || !text(s, s.id, A)) return false;
    const added = await readSpan(s.file, s.before, size - s.before);
    if (
      added.at(-1) !== 0x0a ||
      !new TextDecoder('utf-8', { fatal: true }).decode(added).includes(A)
    )
      return false;
    grown = size;
    return true;
  }, 'root persisted model output during gate');
  assert.equal(state(s.gate), gateState.entered);
  return grown;
}

await test('A9: blocked Agent B append does not prevent root, Agent C or Storage progress', async (t) => {
  const s = await scenario(t, 'runtime-append');
  await Promise.race([
    s.fail.promise,
    (async () => {
      arm(s.gate);
      s.release(1);
      await entered(s.gate);
      s.release(0);
      s.release(2);
      const grown = await rootAppend(s);
      await waitFor(() => text(s, s.actors.get('C'), 'C progress'), 'unrelated C model output');
      await waitFor(
        () =>
          s.events.some(
            (event) =>
              event.type === 'run_end' && event.sessionId === s.id && event.outcome === 'success',
          ),
        'root settlement',
      );
      assert.ok((await s.engine.inspect()).sessions.some((item) => item.id === s.actors.get('B')));
      assert.equal(state(s.gate), gateState.entered);
      assert.ok(
        !s.events.some(
          (event) => event.type === 'run_end' && event.sessionId === s.actors.get('B'),
        ),
      );
      await waitFor(() => state(s.gate) === gateState.finished, 'Agent gate complete');
      report(t, s, { appendedDuringGate: grown - s.before });
    })(),
  ]);
});

for (const kind of ['storage-commit', 'storage-read'] as const) {
  await test(
    kind === 'storage-commit'
      ? 'A10: blocked COMMIT holds send ACK while root and Agent C advance'
      : 'A11: Storage verifies the confirmed long JSONL prefix while root actively appends',
    async (t) => {
      const s = await scenario(t, kind);
      await Promise.race([
        s.fail.promise,
        (async () => {
          arm(s.gate);
          s.release(1);
          await entered(s.gate);
          let inspected = false;
          const inspection = s.engine.inspect().then((view) => {
            inspected = true;
            return view;
          });
          void inspection.catch(s.fail.reject);
          s.release(0);
          if (kind === 'storage-commit') s.release(2);
          const grown = await rootAppend(s);
          if (kind === 'storage-commit')
            await waitFor(
              () => text(s, s.actors.get('C'), 'C progress'),
              'unrelated C model output',
            );
          assert.equal(state(s.gate), gateState.entered);
          assert.equal(inspected, false);
          assert.ok(
            !s.events.some(
              (event) =>
                event.type === 'message' && event.sessionId === s.id && event.state === 'pending',
            ),
          );
          assert.ok(
            !s.events.some(
              (event) =>
                event.type === 'tool_end' &&
                event.sessionId === s.actors.get('B') &&
                event.name === 'send_message',
            ),
          );
          const { messages } = await inspection;
          const accepted = messages.find((row) => row.to === s.id && row.text === mail);
          assert.ok(accepted);
          assert.equal(accepted.acceptedPrefix, s.before);
          assert.equal(accepted.acceptedLeaf, s.oldLeaf);
          await waitFor(
            () =>
              s.events.some(
                (event) =>
                  event.type === 'tool_end' &&
                  event.sessionId === s.actors.get('B') &&
                  event.name === 'send_message',
              ),
            'dependent tool completion after Storage gate',
          );
          const readBytes = Atomics.load(s.gate.words, 5);
          if (kind === 'storage-read') {
            assert.equal(
              Atomics.load(s.gate.words, 4),
              s.before,
              'requested only the confirmed watermark',
            );
            assert.equal(readBytes, s.before, 'read only the confirmed watermark');
            assert.notEqual(await leafAt(s.file, grown), s.oldLeaf);
            assert.equal(digest(await readSpan(s.file, 0, s.before)), s.prefixHash);
          }
          const heaps = await workerHeaps();
          assert.ok(
            heaps.some(
              (entry) =>
                entry.layer === 'storage' && entry.threadId === Atomics.load(s.gate.words, 3),
            ),
          );
          report(t, s, {
            entries: s.entries,
            confirmedPrefix: s.before,
            readBytes,
            appendedDuringGate: grown - s.before,
            workers: heaps,
          });
        })(),
      ]);
    },
  );
}
