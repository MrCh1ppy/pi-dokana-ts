import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import {
  appendFileSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { openDokana, sessionId, type Point, type RoleSpec } from '@dokana/engine';
import { agentMessage } from '../dist/core/mail.js';
import { RpcError } from '../dist/core/rpc.js';
import type { Dokana, DokanaEvent, OpenDokanaOptions } from '../dist/manager/api.js';
import { startManager, type ManagerPorts } from '../dist/manager/manager.js';
import type { AgentEvent, AgentInput, AgentPrepare } from '../dist/runtime/protocol.js';
import { Storage } from '../dist/storage/client.js';

type Handlers = Parameters<ManagerPorts['runtime']>[1];
const timestamp = '2026-12-10T00:00:00.000Z';
class Runtime {
  at?: Point;
  prepareOptions?: AgentPrepare;
  input?: AgentInput;
  readonly steerings: AgentInput[] = [];
  closed = false;
  disposal?: Promise<void>;
  constructor(
    readonly handlers: Handlers,
    readonly generation: string,
    readonly log: string[],
  ) {}

  prepare(options: AgentPrepare) {
    this.prepareOptions = options;
    const { workspace, file } = options;
    this.log.push(`prepare:${options.mode}`);
    if (options.mode === 'new') {
      writeFileSync(
        file,
        `${JSON.stringify({ type: 'session', cwd: workspace, id: randomUUID(), version: 3, timestamp })}\n`,
        { flag: 'wx' },
      );
    }
    const entries = readFileSync(file, 'utf8')
      .trimEnd()
      .split('\n')
      .map((line) => JSON.parse(line) as { id: string });
    this.at = {
      workspace,
      file,
      pi: sessionId(entries[0]?.id),
      leaf: entries.length > 1 ? (entries.at(-1)?.id ?? null) : null,
      prefix: statSync(file).size,
    };
    return Promise.resolve({ ...this.at, branch: null });
  }
  activate() {
    this.log.push('activate');
    return Promise.resolve();
  }
  point() {
    assert.ok(this.at);
    return { ...this.at };
  }
  position() {
    return Promise.resolve(this.point());
  }
  admit(input: AgentInput) {
    assert.equal(this.input, undefined);
    this.input = input;
    this.observe(input);
    return Promise.resolve();
  }
  steer(input: AgentInput) {
    assert.equal(input.runId, this.input?.runId);
    this.steerings.push(input);
    this.observe(input);
    return Promise.resolve();
  }
  observe(input: AgentInput) {
    if (input.kind !== 'mail') return;
    const at = this.at;
    assert.ok(at);
    const id = randomUUID();
    appendFileSync(
      at.file,
      `${JSON.stringify({ type: 'custom_message', id, parentId: at.leaf, timestamp, ...agentMessage(input.message) })}\n`,
    );
    at.leaf = id;
    at.prefix = statSync(at.file).size;
    this.handlers.event({
      type: 'observed',
      runId: input.runId,
      point: this.point(),
      message: input.message,
    });
  }
  settle(outcome: 'success' | 'cancelled' | { error: string }) {
    const input = this.input;
    assert.ok(input);
    const { runId } = input;
    delete this.input;
    this.handlers.event({
      type: 'settled',
      point: this.point(),
      runId,
      aborted: outcome === 'cancelled',
      ...(typeof outcome === 'object'
        ? outcome
        : outcome === 'success'
          ? { body: 'actual result' }
          : {}),
    });
    this.handlers.event({ type: 'idle', runId });
  }
  abort() {
    if (this.input) this.settle('cancelled');
    return Promise.resolve();
  }
  close() {
    this.log.push('runtime-close');
    this.closed = true;
    return this.disposal ?? Promise.resolve();
  }
}

const childRole: RoleSpec = {
  name: 'child',
  prompt: '',
  tools: [],
  capabilities: { spawnProfiles: ['child'], sendMessageTo: ['parent'], stopChildren: false },
};
function fixture(t: TestContext, mutation?: 'unknown-spawn', expectedCloseFailure = false) {
  const workspace = mkdtempSync(join(tmpdir(), 'dokana-manager-'));
  const sessionFile = join(workspace, 'explicit.jsonl');
  const options: OpenDokanaOptions = {
    workspace,
    sessionFile,
    state: join(workspace, 'state'),
    agentDir: workspace,
    sessionDir: join(workspace, 'sessions'),
    entry: {
      ...childRole,
      name: 'entry',
      model: { provider: 'p', id: 'entry' },
      capabilities: { spawnProfiles: ['child'], sendMessageTo: ['child'], stopChildren: true },
    },
    profile(name) {
      assert.equal(name, 'child');
      return childRole;
    },
  };
  const log: string[] = [];
  const runtimes: Runtime[] = [];
  const storages: Storage[] = [];
  const cleanups: (() => Promise<void>)[] = [];
  const ports: ManagerPorts = {
    storage: (epoch, change, fault) => {
      const storage = new Storage(epoch, change, fault);
      storages.push(storage);
      const lock = storage.lock.bind(storage);
      const close = storage.close.bind(storage);
      cleanups.push(close);
      storage.lock = async (value) => {
        await lock(value);
        log.push('locked');
      };
      storage.close = async () => {
        log.push('storage-close');
        await close();
      };
      if (mutation)
        storage.spawn = () => Promise.reject(new RpcError('Unknown commit', 'unknown', 'TEST'));
      return storage;
    },
    runtime: (_epoch, handlers, generation) => {
      const runtime = new Runtime(handlers, generation, log);
      runtimes.push(runtime);
      return runtime;
    },
  };
  const engines: Dokana[] = [];
  t.after(async () => {
    if (expectedCloseFailure) {
      // A failed close must retain the production writer. This fixture knows its fake
      // Runtimes cannot run external tools and explicitly releases the test Storage.
      await Promise.allSettled(engines.map((engine) => engine.close()));
      await Promise.all(cleanups.map((close) => close()));
    } else {
      await Promise.all(engines.map((engine) => engine.close()));
    }
    rmSync(workspace, { recursive: true, force: true });
  });
  async function open() {
    const engine = await startManager(options, ports);
    engines.push(engine);
    return engine;
  }
  return { open, runtimes, storages, log, options };
}

async function eventually<T>(read: () => Promise<T | undefined>): Promise<T> {
  const end = Date.now() + 3_000;
  do {
    const value = await read();
    if (value !== undefined) return value;
    await delay(5);
  } while (Date.now() < end);
  assert.fail('Condition did not become true');
}

await test('ordered observed/settled events, real result, and context ACK during close', async (t) => {
  const { open, runtimes, log } = fixture(t);
  const engine = await open();
  assert.deepEqual(log.slice(0, 3), ['locked', 'prepare:new', 'activate']);
  const root = runtimes[0];
  assert.ok(root);
  assert.equal(engine.root, root.point().pi);
  const events: DokanaEvent[] = [];
  engine.subscribe((event) => events.push(event));
  await engine.prompt(engine.root, 'delegate');
  assert.ok(root.input);
  const { runId } = root.input;
  await assert.rejects(
    async () =>
      await root.handlers.tool({
        type: 'spawn',
        runId,
        callId: 'bad',
        profile: 'forbidden',
        message: 'tool input',
      }),
    /Forbidden/u,
  );
  await assert.rejects(
    async () =>
      await root.handlers.tool({
        type: 'spawn',
        runId: 'stale',
        callId: 'bad',
        profile: 'child',
        message: 'tool input',
      }),
    /Unknown tool/u,
  );
  const childId = sessionId(
    await root.handlers.tool({
      type: 'spawn',
      runId,
      callId: 'good',
      profile: 'child',
      message: 'assignment',
    }),
  );
  const child = await eventually(() =>
    Promise.resolve(runtimes[1]?.input ? runtimes[1] : undefined),
  );
  assert.equal(child.prepareOptions?.defaultModel?.id, 'entry');
  const childInput = child.input;
  assert.equal(childInput?.kind, 'mail');
  await engine.prompt(childId, 'trusted direct child prompt');
  assert.equal(child.steerings.at(-1)?.kind, 'user');
  assert.ok(childInput);
  const text: AgentEvent = { type: 'text', runId: childInput.runId, delta: 'answer delta' };
  child.handlers.event(text);
  child.settle('success');
  await eventually(async () =>
    (await engine.inspect()).messages.find((m) => m.kind === 'result' && m.state === 'context'),
  );
  assert.equal(root.steerings[0]?.runId, runId);
  assert.equal(root.steerings[0].kind, 'mail');
  assert.equal(
    (await engine.inspect()).runs.find((view) => view.sessionId === childId)?.text,
    'answer delta',
  );
  await eventually(() => Promise.resolve(child.closed ? true : undefined));
  child.handlers.event(text);
  assert.equal(events.filter((event) => event.type === 'text').length, 1);
  const before = engine.close();
  assert.equal(engine.close(), before);
  await before;
  assert.equal(log.at(-1), 'storage-close');
  const rootEnd = events.find((e) => e.type === 'run_end' && e.sessionId === engine.root);
  assert.ok(rootEnd?.type === 'run_end');
  assert.equal(rootEnd.outcome, 'cancelled');
  assert.equal(String(rootEnd.generation), root.generation);
  assert.ok(
    events.every(
      (event, index) => index === 0 || event.sequence > (events[index - 1]?.sequence ?? 0),
    ),
  );
  const reopened = await open();
  assert.equal(reopened.root, engine.root);
  const snapshot = await reopened.inspect();
  assert.deepEqual(
    snapshot.messages.map((message) => [message.text, message.state]),
    [
      ['assignment', 'done'],
      ['actual result', 'done'],
    ],
  );
});

await test('failed runs publish a safe reason and the next run resets it on the same worker', async (t) => {
  const { open, runtimes } = fixture(t);
  const engine = await open();
  const root = runtimes[0];
  assert.ok(root);
  const events: DokanaEvent[] = [];
  engine.subscribe((event) => events.push(event));
  await engine.prompt(engine.root, 'first');
  assert.ok(root.input);
  const first = root.input.runId;
  assert.equal(
    events.some((event) => event.type === 'run_end'),
    false,
  );
  root.handlers.event({ type: 'text', runId: first, delta: 'first output' });
  root.settle({ error: 'Provider returned 401: Authorization: Bearer test-secret\n\u001b[2J' });
  await eventually(async () =>
    !(await engine.inspect()).busy.includes(engine.root) ? true : undefined,
  );
  const ended = events.find((event) => event.type === 'run_end');
  assert.ok(ended);
  assert.equal(ended.outcome, 'failed');
  assert.equal(ended.reason, 'Model turn failed');
  const failed = (await engine.inspect()).runs.find((view) => view.sessionId === engine.root);
  assert.ok(failed);
  assert.equal(failed.outcome, ended.outcome);
  assert.equal(failed.reason, ended.reason);
  assert.doesNotMatch(JSON.stringify([events, failed]), /Authorization|test-secret|\\u001b/u);
  await engine.prompt(engine.root, 'second');
  assert.ok(root.input);
  const second = root.input.runId;
  assert.notEqual(second, first);
  const active = (await engine.inspect()).runs.find((view) => view.sessionId === engine.root);
  assert.equal(active?.text, '');
  assert.equal(active.outcome, undefined);
  assert.equal(active.reason, undefined);
  root.handlers.event({ type: 'text', runId: first, delta: 'stale' });
  root.handlers.event({ type: 'text', runId: second, delta: 'second output' });
  root.settle('success');
  await eventually(async () =>
    !(await engine.inspect()).busy.includes(engine.root) ? true : undefined,
  );
  assert.deepEqual(
    events.map((event) => event.type),
    ['run_start', 'text', 'run_end', 'run_start', 'text', 'run_end'],
  );
  const succeeded = events.at(-1);
  assert.equal(succeeded?.type, 'run_end');
  assert.equal(succeeded.outcome, 'success');
  assert.equal(succeeded.reason, undefined);
  assert.ok(
    events.every((event) => 'generation' in event && String(event.generation) === root.generation),
  );
  assert.deepEqual(
    events.flatMap((event) => (event.type === 'text' ? [event.text] : [])),
    ['first output', 'second output'],
  );
});

await test('confirmed zero-builtins worker exit pauses only its inbox until operator review', async (t) => {
  const { open, runtimes, storages } = fixture(t);
  const engine = await open();
  const root = runtimes[0];
  assert.ok(root);
  const events: DokanaEvent[] = [];
  engine.subscribe((event) => events.push(event));
  await engine.prompt(engine.root, 'delegate');
  assert.ok(root.input);
  const childId = sessionId(
    await root.handlers.tool({
      type: 'spawn',
      runId: root.input.runId,
      callId: 'child',
      profile: 'child',
      message: 'side effects unknown',
    }),
  );
  const child = await eventually(() =>
    Promise.resolve(runtimes[1]?.input ? runtimes[1] : undefined),
  );
  const storage = storages[0];
  assert.ok(storage);
  const send = storage.send.bind(storage);
  const started = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  storage.send = async (...args) => {
    started.resolve(undefined);
    await release.promise;
    return send(...args);
  };
  assert.ok(child.input?.kind === 'mail');
  const interrupted = child.input.message.id;
  const authorizedWrite = Promise.resolve().then(() =>
    child.handlers.tool({
      type: 'send',
      runId: child.input?.runId ?? '',
      callId: 'accepted before exit',
      target: engine.root,
      content: 'durably accepted send',
    }),
  );
  await started.promise;
  child.disposal = Promise.reject(new RpcError('Worker exited', 'unknown', 'RUNTIME_EXITED'));
  child.handlers.fault(new Error('worker lost'));
  try {
    const sealing = await engine.inspect();
    assert.ok(sealing.busy.includes(childId));
    assert.equal(sealing.messages.find((message) => message.id === interrupted)?.state, 'context');
    await assert.rejects(engine.decide(interrupted, 'retry', 'too early'), /not awaiting review/u);
    assert.equal(runtimes.length, 2);
  } finally {
    release.resolve(undefined);
  }
  await authorizedWrite;
  const pending = await eventually(async () =>
    (await engine.inspect()).messages.find((m) => m.to === childId && m.state === 'needs_review'),
  );
  await assert.rejects(engine.prompt(childId, 'must not reopen'), /requires operator review/u);
  await engine.prompt(engine.root, 'another root input');
  assert.ok(
    root.steerings.some((input) => input.kind === 'user' && input.text === 'another root input'),
  );
  assert.ok(events.some((event) => event.type === 'session_fault' && event.sessionId === childId));
  assert.equal(
    events.some((event) => event.type === 'fault'),
    false,
  );
  assert.ok(
    (await engine.inspect()).messages.some((message) => message.text === 'durably accepted send'),
  );
  const replacement = await engine.decide(pending.id, 'retry', 'checked existing effects');
  assert.ok(replacement);
  const successor = await eventually(() =>
    Promise.resolve(runtimes[2]?.input ? runtimes[2] : undefined),
  );
  assert.notEqual(successor.generation, child.generation);
  assert.equal(successor.prepareOptions?.mode, 'existing');
  assert.equal(successor.prepareOptions.leaf, undefined);
});

for (const scenario of ['built-ins', 'forced termination', 'concurrent graceful close'] as const) {
  await test(`worker loss retains the writer fence: ${scenario}`, async (t) => {
    const { open, runtimes, options, log } = fixture(t, undefined, true);
    if (scenario === 'built-ins') options.profile = () => ({ ...childRole, tools: ['bash'] });
    const engine = await open();
    const root = runtimes[0];
    assert.ok(root);
    await engine.prompt(engine.root, 'delegate');
    assert.ok(root.input);
    await root.handlers.tool({
      type: 'spawn',
      runId: root.input.runId,
      callId: 'child',
      profile: 'child',
      message: 'interrupted',
    });
    const child = await eventually(() =>
      Promise.resolve(runtimes[1]?.input ? runtimes[1] : undefined),
    );
    const disposal = Promise.withResolvers<undefined>();
    child.disposal = disposal.promise;
    child.handlers.fault(new Error('worker communication lost'));
    const closing = scenario === 'concurrent graceful close' ? engine.close() : undefined;
    const code = scenario === 'forced termination' ? 'CLOSE_FORCED' : 'RUNTIME_EXITED';
    disposal.reject(new RpcError('Unclean exit', 'unknown', code));
    if (!closing) {
      await eventually(async () => (await engine.inspect()).fault);
      await assert.rejects(engine.prompt(engine.root, 'must be fenced'), /Unclean exit/u);
    }
    await assert.rejects(closing ?? engine.close(), /writer retained/u);
    assert.equal(log.includes('storage-close'), false);
  });
}

await test('unknown Storage mutation fences all subsequent admissions', async (t) => {
  const { open, runtimes, log } = fixture(t, 'unknown-spawn');
  const engine = await open();
  const root = runtimes[0];
  assert.ok(root);
  await engine.prompt(engine.root, 'delegate');
  const events: DokanaEvent[] = [];
  engine.subscribe((event) => events.push(event));
  assert.ok(root.input);
  const runId = root.input.runId;
  await assert.rejects(
    async () =>
      await root.handlers.tool({
        type: 'spawn',
        runId,
        callId: 'unknown',
        profile: 'child',
        message: 'assignment',
      }),
    /Unknown commit/u,
  );
  await assert.rejects(engine.prompt(engine.root, 'forbidden now'), /Unknown commit/u);
  assert.equal((await engine.inspect()).fault, 'Unknown commit');
  assert.equal(events.filter((event) => event.type === 'fault').length, 1);
  assert.equal(log.includes('storage-close'), false);
  await engine.close();
});

await test('active stop accepts only the revoked generation’s disposal acknowledgement', async (t) => {
  const { open, runtimes } = fixture(t);
  const engine = await open();
  const root = runtimes[0];
  assert.ok(root);
  await engine.prompt(engine.root, 'delegate');
  assert.ok(root.input);
  const rootRun = root.input.runId;
  const child = sessionId(
    await root.handlers.tool({
      type: 'spawn',
      runId: rootRun,
      callId: 'child',
      profile: 'child',
      message: 'active assignment',
    }),
  );
  const worker = await eventually(() =>
    Promise.resolve(runtimes[1]?.input ? runtimes[1] : undefined),
  );
  assert.ok(worker.input);
  const childRun = worker.input.runId;
  await root.handlers.tool({ type: 'stop', runId: rootRun, callId: 'stop', target: child });
  assert.equal(worker.closed, true);
  assert.equal(
    (await engine.inspect()).sessions.find((actor) => actor.id === child)?.stopped,
    true,
  );
  await assert.rejects(
    async () =>
      await worker.handlers.tool({
        type: 'send',
        runId: childRun,
        callId: 'late',
        target: engine.root,
        content: 'late',
      }),
    /Expired runtime/u,
  );
  await engine.prompt(engine.root, 'still open');
});

await test('stop rejects a concurrent live descendant or fences child spawn', async (t) => {
  const { open, runtimes } = fixture(t);
  const engine = await open();
  const root = runtimes[0];
  assert.ok(root);
  await engine.prompt(engine.root, 'delegate');
  assert.ok(root.input);
  const rootRun = root.input.runId;
  const child = sessionId(
    await root.handlers.tool({
      type: 'spawn',
      runId: rootRun,
      callId: 'child',
      profile: 'child',
      message: 'assignment',
    }),
  );
  const worker = await eventually(() =>
    Promise.resolve(runtimes[1]?.input ? runtimes[1] : undefined),
  );
  assert.ok(worker.input);
  const childRun = worker.input.runId;
  const spawn = Promise.resolve().then(() =>
    worker.handlers.tool({
      type: 'spawn',
      runId: childRun,
      callId: 'grandchild',
      profile: 'child',
      message: 'descendant assignment',
    }),
  );
  const stop = Promise.resolve().then(() =>
    root.handlers.tool({ type: 'stop', runId: rootRun, callId: 'stop', target: child }),
  );
  const outcomes = await Promise.allSettled([spawn, stop]);
  assert.equal(outcomes.filter(({ status }) => status === 'fulfilled').length, 1);
  const { sessions } = await engine.inspect();
  if (outcomes[1].status === 'fulfilled') {
    assert.equal(sessions.find((actor) => actor.id === child)?.stopped, true);
    assert.equal(worker.closed, true);
    assert.equal(
      sessions.some((actor) => actor.parent === child),
      false,
    );
  } else {
    assert.equal(sessions.find((actor) => actor.id === child)?.stopped, false);
    assert.equal(
      sessions.some((actor) => actor.parent === child && !actor.stopped),
      true,
    );
  }
});

await test('headless entry opens actual workers, excludes a second writer, and reopens the explicit path', async (t) => {
  const { options } = fixture(t);
  const entry: RoleSpec = {
    name: options.entry.name,
    prompt: options.entry.prompt,
    tools: options.entry.tools,
    capabilities: options.entry.capabilities,
  };
  const timing: string[] = [];
  const config = {
    ...options,
    entry,
    timing(name: string) {
      timing.push(name);
    },
  };
  const first = await openDokana(config);
  t.after(() => first.close());
  const opened = await first.inspect();
  assert.deepEqual(
    opened.sessions.map((actor) => actor.id),
    [first.root],
  );
  await assert.rejects(openDokana(config), /locked/u);
  await first.close();
  const reopened = await openDokana(config);
  t.after(() => reopened.close());
  assert.equal(reopened.root, first.root);
  assert.notEqual((await reopened.inspect()).engineEpoch, opened.engineEpoch);
  assert.ok(timing.includes('agent.prepare') && timing.includes('storage.rpc.lock'));
  await reopened.close();
});
