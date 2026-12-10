import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openDokana } from '@dokana/engine';
import type { DokanaEvent, RoleSpec } from '@dokana/engine';
import { startMainDiagnostics, startTiming } from '../dist/core/metrics.js';
import type { DiagnosticsWindow } from '../dist/core/metrics.js';
import {
  activeWorkerCount,
  arm,
  gateState,
  installGates,
  state,
  workerHeaps,
} from './fixtures/worker-gate.js';
import type { Gate } from './fixtures/worker-gate.js';
import { localModel } from './model.js';

const modelRef = { provider: 'local', id: 'mock' };
function role(name: string, spawnProfiles: string[] = []): RoleSpec {
  return {
    name,
    prompt: `fixture-role:${name}`,
    model: modelRef,
    tools: [],
    capabilities: { spawnProfiles, sendMessageTo: [], stopChildren: false },
  };
}

async function workspace(t: TestContext) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), 'dokana-worker-isolation-')));
  const cleanups: (() => void | Promise<void>)[] = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  const stateDir = join(dir, 'state');
  const sessionDir = join(dir, 'sessions');
  await mkdir(stateDir);
  await mkdir(sessionDir);
  return { options: { workspace: dir, state: stateDir, agentDir: dir, sessionDir }, cleanups };
}

function heartbeat(t: TestContext) {
  const windows: DiagnosticsWindow[] = [];
  const diagnostics = startMainDiagnostics({
    report(window) {
      windows.push(window);
    },
    intervalMs: 100,
    resolutionMs: 10,
  });
  const ticks: number[] = [];
  const timer = setInterval(() => ticks.push(performance.now()), 10);
  t.after(() => {
    clearInterval(timer);
    diagnostics.stop();
  });
  return { windows, ticks, timing: diagnostics.timing };
}

async function waitFor(condition: () => boolean | Promise<boolean>, what: string, ms = 4_000) {
  const end = performance.now() + ms;
  do {
    if (await condition()) return;
    await delay(5);
  } while (performance.now() < end);
  assert.fail(`Timed out waiting for ${what}`);
}

async function entered(gate: Gate) {
  await waitFor(() => state(gate) >= gateState.entered, `${gate.kind} to enter`);
  assert.equal(state(gate), gateState.entered, `${gate.kind} finished before observing overlap`);
  return performance.now();
}

async function diagnosticsDuring(
  ui: ReturnType<typeof heartbeat>,
  since: number,
  fromWindow: number,
  gate: Gate,
) {
  // The second window is wholly contained in the fixture wait, not just a partial overlap.
  await waitFor(() => {
    assert.equal(state(gate), gateState.entered, `${gate.kind} must still be blocked`);
    return ui.windows.length > fromWindow + 1;
  }, 'blocked-window diagnostics');
  const ticks = ui.ticks.filter((tick) => tick >= since).length;
  assert.ok(ticks >= 3, 'main/UI timer did not keep ticking');
  const window = ui.windows[fromWindow + 1];
  assert.ok(window?.eventLoopDelay);
  return { window, ticks };
}

async function finished(gate: Gate) {
  await waitFor(() => state(gate) === gateState.finished, `${gate.kind} to exit`);
  const elapsed = Atomics.load(gate.words, 2);
  assert.ok(elapsed >= 300, `expected a real synchronous pause, got ${String(elapsed)}ms`);
  const threadId = Atomics.load(gate.words, 3);
  assert.ok(threadId > 0, 'gate must run in a real Worker, never on the main thread');
  return { elapsed, threadId };
}

function report(
  t: TestContext,
  windows: readonly DiagnosticsWindow[],
  data: object,
  blocked: Awaited<ReturnType<typeof diagnosticsDuring>>,
  timing: string,
  measuredOp?: string,
) {
  const sampledTiming = windows.find((entry) => entry.timings[timing])?.timings[timing];
  assert.ok(sampledTiming);
  const { window, ticks } = blocked;
  const timings = { [timing]: sampledTiming };
  if (measuredOp) {
    const workerTiming = windows
      .map((entry) => entry.timings[measuredOp])
      .find((entry) => (entry?.maxMs ?? 0) >= 300);
    assert.ok(workerTiming, `${measuredOp} must report the blocked worker operation`);
    timings[measuredOp] = workerTiming;
  }
  t.diagnostic(
    JSON.stringify({
      ...data,
      ticksDuringGate: ticks,
      eventLoopDelay: window.eventLoopDelay,
      elu: window.elu,
      rss: window.memory.rss,
      heapUsed: window.memory.heapUsed,
      timings,
    }),
  );
}

async function historyFile(sessionFile: string, workspace: string, root: string, entries = 20_000) {
  const timestamp = '2026-01-01T00:00:00.000Z';
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: root, cwd: workspace, timestamp }),
  ];
  for (let i = 0; i < entries; i++) {
    lines.push(
      JSON.stringify({
        type: 'custom',
        customType: 'fixture',
        data: i === entries - 1 ? '中🙂'.repeat(120) : 'x'.repeat(240),
        id: i.toString(16).padStart(8, '0'),
        parentId: i ? (i - 1).toString(16).padStart(8, '0') : null,
        timestamp,
      }),
    );
  }
  const text = `${lines.join('\n')}\n`;
  await writeFile(sessionFile, text);
  return {
    entries,
    initialHash: createHash('sha256').update(text).digest('hex'),
    bytes: (await stat(sessionFile)).size,
  };
}

await test('long JSONL Runtime read does not stall main heartbeat or an independent Storage worker', async (t) => {
  const { options, cleanups } = await workspace(t);
  const sessionFile = join(options.sessionDir, 'long.jsonl');
  const root = 'isolation-long-history';
  const { entries, initialHash, bytes } = await historyFile(sessionFile, options.workspace, root);
  const [read] = installGates({ kind: 'runtime-read', path: sessionFile });
  assert.ok(read);
  const ui = heartbeat(t);
  const fault = Promise.withResolvers<never>();
  const model = await localModel(options.agentDir, () => 'independent', fault.reject);
  cleanups.push(() => {
    model.close();
  });
  const independent = await openDokana({
    ...options,
    entry: role('independent'),
    profile: role,
  });
  cleanups.push(() => independent.close());
  const independentText = Promise.withResolvers<DokanaEvent>();
  independent.subscribe((event) => {
    if (event.type === 'text') independentText.resolve(event);
    if (event.type === 'fault') fault.reject(new Error(event.message));
  });

  async function scenario(read: Gate) {
    let openAck = false;
    arm(read);
    const end = startTiming(ui.timing, 'fixture.long-jsonl.open');
    const opening = openDokana({
      ...options,
      sessionFile,
      entry: role('long'),
      profile: role,
      timing: ui.timing,
    }).then((engine) => {
      openAck = true;
      end();
      cleanups.push(() => engine.close());
      return engine;
    });
    void opening.catch(fault.reject);
    const overlap = await entered(read);
    const fromWindow = ui.windows.length;
    const activeWorkersAtGate = activeWorkerCount();
    const reading = independent.inspect();
    const snapshot = await reading;
    assert.equal(snapshot.sessions[0]?.id, independent.root);
    assert.equal(state(read), gateState.entered, 'independent Storage snapshot missed overlap');
    await independent.prompt(independent.root, 'run while the other Runtime reads');
    assert.equal((await independentText.promise).type, 'text');
    const blocked = await diagnosticsDuring(ui, overlap, fromWindow, read);
    assert.equal(openAck, false, 'open returned before Runtime history preparation ACK');
    const engine = await opening;
    assert.equal(engine.root, root);
    const gate = await finished(read);
    const workers = await workerHeaps();
    assert.equal(workers.length, 4);
    assert.ok(workers.some((worker) => worker.threadId === gate.threadId && worker.usedHeap > 0));

    // Test append/reopen separately from the timed gate. A user turn must not rewrite
    // existing bytes (including a multibyte entry right before the append boundary).
    const appended = Promise.withResolvers<undefined>();
    engine.subscribe((event) => {
      if (event.type === 'fault') fault.reject(new Error(event.message));
      if (event.type === 'run_end' && event.outcome === 'success') appended.resolve(undefined);
    });
    const tail = 'append boundary 尾🙂';
    await engine.prompt(engine.root, tail);
    await appended.promise;
    await engine.close();
    const updated = await readFile(sessionFile);
    assert.ok(updated.length > bytes);
    assert.equal(
      createHash('sha256').update(updated.subarray(0, bytes)).digest('hex'),
      initialHash,
    );
    assert.match(
      new TextDecoder('utf-8', { fatal: true }).decode(updated.subarray(bytes)),
      /尾🙂/u,
    );
    const reopened = await openDokana({
      ...options,
      sessionFile,
      entry: role('reopen'),
      profile: role,
    });
    cleanups.push(() => reopened.close());
    assert.equal(reopened.root, root);

    await waitFor(
      () => ui.windows.some((window) => window.timings['fixture.long-jsonl.open']),
      'JSONL timing window',
    );
    report(
      t,
      ui.windows,
      {
        entries,
        bytes,
        appendedBytes: updated.length - bytes,
        runtimeGate: gate,
        activeWorkersAtGate,
        workers,
      },
      blocked,
      'fixture.long-jsonl.open',
      'agent.prepare',
    );
  }
  await Promise.race([scenario(read), fault.promise]);
});

await test('SQLite COMMIT holds dependent dispatch while Agent B and main/UI advance', async (t) => {
  const { options, cleanups } = await workspace(t);
  const [commit] = installGates({ kind: 'storage-commit' });
  assert.ok(commit);
  const ui = heartbeat(t);
  const fail = Promise.withResolvers<never>();
  const bRequested = Promise.withResolvers<undefined>();
  const cRequested = Promise.withResolvers<undefined>();
  const askC = Promise.withResolvers<undefined>();
  const answerB = Promise.withResolvers<undefined>();
  let rootTurns = 0;
  let bTurns = 0;
  let cStarted = false;
  const model = await localModel(
    options.agentDir,
    async (payload) => {
      const system = JSON.stringify(payload.messages[0]);
      if (system.includes('fixture-role:B')) {
        // Pi's first mail observation is projected only after a subsequent SDK event.
        // Run a real read-only local tool before holding the provider response.
        if (++bTurns === 1) return { name: 'ls', args: { path: options.workspace } };
        bRequested.resolve(undefined);
        await answerB.promise;
        return 'B independent progress';
      }
      if (system.includes('fixture-role:C')) {
        cStarted = true;
        cRequested.resolve(undefined);
        return 'C after ACK';
      }
      assert.match(system, /fixture-role:A/u);
      const spawn = (profile: string) => ({
        name: 'spawn_agent',
        args: { profile, message: `begin ${profile}` },
      });
      if (++rootTurns === 1) return spawn('B');
      if (rootTurns === 2) {
        await askC.promise;
        return spawn('C');
      }
      return 'A finished';
    },
    fail.reject,
  );
  cleanups.push(() => {
    model.close();
  });
  const engine = await openDokana({
    ...options,
    entry: role('A', ['B', 'C']),
    profile(name) {
      return name === 'B' ? { ...role(name), tools: ['ls'] } : role(name);
    },
    timing: ui.timing,
  });
  cleanups.push(async () => {
    askC.resolve(undefined);
    answerB.resolve(undefined);
    await engine.close();
  });
  const events: DokanaEvent[] = [];
  engine.subscribe((event) => {
    events.push(event);
    if (event.type === 'fault') fail.reject(new Error(event.message));
  });

  async function scenario(gate: Gate) {
    await engine.prompt(engine.root, 'start two children');
    await bRequested.promise;
    let bId: string | undefined;
    await waitFor(async () => {
      const snapshot = await engine.inspect();
      bId = snapshot.sessions.find((actor) => actor.profile === 'B')?.id;
      return !!bId && snapshot.messages.some((m) => m.to === bId && m.state === 'context');
    }, 'Agent B context ACK');
    assert.ok(bId);
    const initialSessions = events.filter(
      (event) => event.type === 'session' && event.state === 'created',
    ).length;
    const initialToolEnds = events.filter((event) => event.type === 'tool_end').length;
    arm(gate);
    askC.resolve(undefined);
    const overlap = await entered(gate);
    const fromWindow = ui.windows.length;
    const activeWorkersAtGate = activeWorkerCount();
    const endTiming = startTiming(ui.timing, 'fixture.storage.snapshot-behind-commit');
    let inspected = false;
    const inspection = engine.inspect().then((view) => {
      inspected = true;
      endTiming();
      return view;
    });
    void inspection.catch(fail.reject);
    answerB.resolve(undefined);
    await waitFor(
      () =>
        events.some(
          (event) =>
            event.type === 'text' &&
            event.sessionId === bId &&
            event.text.includes('B independent'),
        ),
      'Agent B UI text',
    );
    const blocked = await diagnosticsDuring(ui, overlap, fromWindow, gate);
    assert.equal(inspected, false, 'Storage request bypassed blocked SQLite COMMIT');
    assert.equal(cStarted, false, 'dependent child dispatched before durable spawn ACK');
    assert.equal(
      events.filter((event) => event.type === 'session' && event.state === 'created').length,
      initialSessions,
    );
    assert.equal(events.filter((event) => event.type === 'tool_end').length, initialToolEnds);
    const view = await inspection;
    assert.ok(view.sessions.some((actor) => actor.profile === 'C'));
    await cRequested.promise;
    const storageGate = await finished(gate);
    const workers = await workerHeaps();
    assert.equal(activeWorkersAtGate, 3);
    assert.ok(
      workers.some((worker) => worker.threadId === storageGate.threadId && worker.usedHeap > 0),
    );
    await waitFor(
      () => ui.windows.some((window) => window.timings['fixture.storage.snapshot-behind-commit']),
      'Storage timing window',
    );
    report(
      t,
      ui.windows,
      { storageGate, activeWorkersAtGate, workers },
      blocked,
      'fixture.storage.snapshot-behind-commit',
      'storage.rpc.spawn',
    );
  }
  await Promise.race([scenario(commit), fail.promise]);
});

// Both acceptance cases use one bound Manager, one Storage and two real Agent Runtimes.
async function sameBinding(t: TestContext, kind: 'runtime-append' | 'storage-read') {
  const { options, cleanups } = await workspace(t);
  const sessionFile = join(options.sessionDir, 'same-binding.jsonl');
  const root = `same-binding-${kind}`;
  const history = await historyFile(
    sessionFile,
    options.workspace,
    root,
    kind === 'runtime-append' ? 1 : 20_000,
  );
  const [gate] = installGates({ kind, path: sessionFile });
  assert.ok(gate);
  const ui = heartbeat(t);
  const fault = Promise.withResolvers<never>();
  const aReady = Promise.withResolvers<undefined>();
  const bReady = Promise.withResolvers<undefined>();
  const releaseA = Promise.withResolvers<undefined>();
  const releaseB = Promise.withResolvers<undefined>();
  const aText = 'A advances 尾🙂';
  const bText = 'B advances independently';
  const bMail = 'B sends to A using the confirmed prefix';
  let aTurns = 0;
  let bTurns = 0;
  const model = await localModel(
    options.agentDir,
    async (payload) => {
      const system = JSON.stringify(payload.messages[0]);
      if (system.includes('fixture-role:B')) {
        if (++bTurns === 1) return { name: 'ls', args: { path: options.workspace } };
        if (bTurns === 2) {
          bReady.resolve(undefined);
          await releaseB.promise;
          if (kind === 'storage-read')
            return { name: 'send_message', args: { target: root, content: bMail } };
        }
        return bText;
      }
      assert.match(system, /fixture-role:A/u);
      if (++aTurns === 1)
        return { name: 'spawn_agent', args: { profile: 'B', message: 'begin B' } };
      if (aTurns === 2) {
        aReady.resolve(undefined);
        await releaseA.promise;
      }
      return aText;
    },
    fault.reject,
  );
  cleanups.push(() => {
    model.close();
  });
  const engine = await openDokana({
    ...options,
    sessionFile,
    entry: role('A', ['B']),
    profile(name) {
      const fixture = role(name);
      return {
        ...fixture,
        tools: ['ls'],
        capabilities: { ...fixture.capabilities, sendMessageTo: ['parent'] },
      };
    },
    timing: ui.timing,
  });
  cleanups.push(async () => {
    releaseA.resolve(undefined);
    releaseB.resolve(undefined);
    await engine.close();
  });
  assert.equal(engine.root, root);
  const events: DokanaEvent[] = [];
  engine.subscribe((event) => {
    events.push(event);
    if (event.type === 'fault') fault.reject(new Error(event.message));
  });
  const bId = await Promise.race([
    fault.promise,
    (async () => {
      await engine.prompt(engine.root, 'prepare same binding');
      await Promise.all([aReady.promise, bReady.promise]);
      // Take the Storage barrier before arming the gate. The read-only builtin in B's first
      // turn gives Pi a subsequent event to publish the persisted mail's context proof.
      await waitFor(async () => {
        const view = await engine.inspect();
        const child = view.sessions.find((actor) => actor.profile === 'B');
        return (
          !!child &&
          view.messages.some((message) => message.to === child.id && message.state === 'context')
        );
      }, 'same-binding B context ACK');
      return (await engine.inspect()).sessions.find((actor) => actor.profile === 'B')?.id;
    })(),
  ]);
  assert.ok(bId);
  return {
    bId,
    engine,
    events,
    fault,
    gate,
    history,
    releaseA,
    releaseB,
    aText,
    bText,
    bMail,
    sessionFile,
    ui,
  };
}

await test('existing Runtime A blocks in a synchronous Pi append while B and the same Storage advance', async (t) => {
  const { bId, engine, events, fault, gate, releaseA, releaseB, bText, ui } = await sameBinding(
    t,
    'runtime-append',
  );
  async function scenario() {
    const end = startTiming(ui.timing, 'fixture.runtime-A.settle');
    arm(gate);
    releaseA.resolve(undefined);
    const overlap = await entered(gate);
    const fromWindow = ui.windows.length;
    const activeWorkersAtGate = activeWorkerCount();
    assert.equal(activeWorkersAtGate, 3, 'expect A, B and one shared Storage');
    releaseB.resolve(undefined);
    const view = await engine.inspect();
    assert.ok(view.sessions.some((actor) => actor.id === bId && actor.parent === engine.root));
    await waitFor(
      () =>
        events.some(
          (event) => event.type === 'text' && event.sessionId === bId && event.text.includes(bText),
        ),
      'same-binding B UI text',
    );
    const blocked = await diagnosticsDuring(ui, overlap, fromWindow, gate);
    const rootSettled = () =>
      events.some(
        (event) =>
          event.type === 'run_end' &&
          event.sessionId === engine.root &&
          event.outcome === 'success',
      );
    assert.equal(rootSettled(), false, 'A could not settle before its blocked history append');
    const runtimeGate = await finished(gate);
    await waitFor(rootSettled, 'Runtime A settlement after append release');
    end();
    await waitFor(
      () => ui.windows.some((window) => window.timings['fixture.runtime-A.settle']),
      'Runtime A timing',
    );
    report(
      t,
      ui.windows,
      { runtimeGate, activeWorkersAtGate },
      blocked,
      'fixture.runtime-A.settle',
    );
  }
  await Promise.race([scenario(), fault.promise]);
});

async function readSpan(file: string, from: number, length: number) {
  const fd = await open(file, 'r');
  try {
    const bytes = Buffer.alloc(length);
    const { bytesRead } = await fd.read(bytes, 0, length, from);
    assert.equal(bytesRead, length);
    return bytes;
  } finally {
    await fd.close();
  }
}

/** Read the latest complete record at a known EOF without decoding the entire fixture on main. */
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

await test('same-binding Storage verifies only the confirmed long JSONL prefix during a real Runtime append', async (t) => {
  const {
    engine,
    events,
    fault,
    gate,
    history,
    releaseA,
    releaseB,
    aText,
    bMail,
    sessionFile,
    ui,
  } = await sameBinding(t, 'storage-read');
  async function scenario() {
    const before = (await stat(sessionFile)).size;
    const oldLeaf = await leafAt(sessionFile, before);
    arm(gate);
    releaseB.resolve(undefined);
    const overlap = await entered(gate);
    const fromWindow = ui.windows.length;
    const activeWorkersAtGate = activeWorkerCount();
    assert.equal(activeWorkersAtGate, 3);
    const requested = Atomics.load(gate.words, 4);
    assert.equal(requested, before, 'readSync requested the known, pre-append watermark');
    assert.ok(requested >= history.bytes);
    let inspected = false;
    const stopSnapshot = startTiming(ui.timing, 'fixture.storage.snapshot-behind-read');
    const inspection = engine.inspect().then((snapshot) => {
      inspected = true;
      stopSnapshot();
      return snapshot;
    });
    void inspection.catch(fault.reject);
    releaseA.resolve(undefined);
    let grown = before;
    await waitFor(async () => {
      grown = (await stat(sessionFile)).size;
      if (
        grown === before ||
        !events.some(
          (event) =>
            event.type === 'text' && event.sessionId === engine.root && event.text.includes(aText),
        )
      )
        return false;
      const added = await readSpan(sessionFile, before, grown - before);
      // Require a complete append containing the actual Runtime response, not just an earlier
      // bookkeeping record or a text UI event emitted ahead of its disk write.
      return (
        added.at(-1) === 0x0a &&
        new TextDecoder('utf-8', { fatal: true }).decode(added).includes(aText)
      );
    }, 'Runtime append and UI text during Storage verification');
    const blocked = await diagnosticsDuring(ui, overlap, fromWindow, gate);
    assert.equal(inspected, false, 'queued Storage snapshot must await long history verification');
    assert.equal(
      events.some(
        (event) =>
          event.type === 'message' && event.sessionId === engine.root && event.state === 'pending',
      ),
      false,
      'do not publish B’s durable send before verification ACK',
    );
    const storageGate = await finished(gate);
    const { messages } = await inspection;
    const accepted = messages.find((row) => row.to === engine.root && row.text === bMail);
    assert.ok(accepted);
    assert.equal(accepted.acceptedPrefix, before);
    assert.equal(accepted.acceptedLeaf, oldLeaf);
    const readBytes = Atomics.load(gate.words, 5);
    assert.equal(
      readBytes,
      before,
      'readStableHistory must not read any bytes appended past the watermark',
    );
    assert.notEqual(
      await leafAt(sessionFile, grown),
      oldLeaf,
      'the visible file advanced beyond the accepted branch leaf',
    );
    await waitFor(
      () => ui.windows.some((window) => window.timings['fixture.storage.snapshot-behind-read']),
      'Storage read timing',
    );
    report(
      t,
      ui.windows,
      {
        entries: history.entries,
        initialBytes: history.bytes,
        confirmedPrefix: before,
        appendedDuringGate: grown - before,
        readBytes,
        storageGate,
        activeWorkersAtGate,
      },
      blocked,
      'fixture.storage.snapshot-behind-read',
      'storage.history.read',
    );
  }
  await Promise.race([scenario(), fault.promise]);
});
