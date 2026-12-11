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
import { MessageChannel } from 'node:worker_threads';
import { openDokana, sessionId, type Point, type RoleSpec } from '@dokana/engine';
import { agentMessage } from '../dist/core/mail.js';
import { RpcError, RpcPeer } from '../dist/core/rpc.js';
import type { Dokana, DokanaEvent, OpenDokanaOptions } from '../dist/manager/api.js';
import { startManagerWorker } from '../dist/manager/client.js';
import { startManager, type ManagerPorts } from '../dist/manager/manager.js';
import {
  agentWorkerEpoch,
  ROOT_BOOTSTRAP,
  type AgentEvent,
  type AgentInput,
  type AgentPrepare,
} from '../dist/runtime/protocol.js';
import { startStorage, Storage } from '../dist/storage/client.js';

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
  const launch = {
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
  } satisfies Omit<OpenDokanaOptions, 'profile'>;
  const options: OpenDokanaOptions = {
    ...launch,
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
  return { open, runtimes, storages, log, options, launch };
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

await test('submit serializes concurrent prompts and fences explicit steer across consecutive runs', async (t) => {
  const { open, runtimes } = fixture(t);
  const engine = await open();
  const root = runtimes[0];
  assert.ok(root);
  const events: DokanaEvent[] = [];
  engine.subscribe((event) => events.push(event));
  const prompt = (requestId: string) =>
    engine.submit({ mode: 'prompt', requestId, sessionId: engine.root, text: requestId });
  const steer = (requestId: string, expectedRunId: string, expectedGeneration: number) =>
    engine.submit({
      mode: 'steer',
      requestId,
      sessionId: engine.root,
      text: requestId,
      expectedRunId,
      expectedGeneration,
    });
  const [first, followup] = await Promise.all([prompt('first'), prompt('followup')]);
  assert.equal(first.disposition, 'started');
  assert.equal(first.requestId, 'first');
  assert.equal(first.sessionId, engine.root);
  assert.deepEqual(followup, { ...first, requestId: 'followup', disposition: 'steered' });
  assert.equal(first.runId, root.input?.runId);
  assert.equal(
    events.some((event) => event.type === 'run_end'),
    false,
  );
  await assert.rejects(steer('wrong generation', first.runId, first.generation + 1), {
    code: 'STALE_RUN',
  });
  assert.deepEqual(await steer('explicit', first.runId, first.generation), {
    ...followup,
    requestId: 'explicit',
  });
  // The steer is queued first, but settlement revokes the run before that request takes the lane.
  const late = steer('ending', first.runId, first.generation);
  root.settle('success');
  const next = prompt('second');
  await assert.rejects(late, { code: 'STALE_RUN' });
  const second = await next;
  assert.equal(second.disposition, 'started');
  assert.notEqual(first.runId, second.runId);
  assert.equal(first.generation, second.generation);
  await assert.rejects(steer('stale', first.runId, first.generation), { code: 'STALE_RUN' });
  assert.deepEqual(
    root.steerings.map((input) => input.kind === 'user' && input.text),
    ['followup', 'explicit'],
  );
  assert.equal((await engine.inspect()).runs[0]?.runId, second.runId);
  assert.deepEqual(
    events.flatMap((event) => ('runId' in event ? [event.runId] : [])),
    [first.runId, first.runId, second.runId],
  );
});

await test('root position integrity failure is fatal and does not replace the root', async (t) => {
  const { open, runtimes } = fixture(t);
  const engine = await open();
  const root = runtimes[0];
  assert.ok(root);
  await engine.prompt(engine.root, 'user input');
  assert.ok(root.input);
  const { runId } = root.input;
  root.handlers.event({
    type: 'settled',
    point: { ...root.point(), file: 'different history' },
    aborted: false,
    runId,
  });
  await eventually(async () => (await engine.inspect()).fault);
  await assert.rejects(engine.prompt(engine.root, 'refused'), /history identity changed/u);
  assert.equal(runtimes.length, 1);
  assert.equal((await engine.inspect()).runs[0]?.outcome, 'failed');
});

await test('root disconnect is fatal and unproven retirement retains the writer', async (t) => {
  const { open, runtimes, log } = fixture(t, undefined, true);
  const engine = await open();
  const root = runtimes[0];
  assert.ok(root);
  root.disposal = Promise.reject(new RpcError('Disconnected', 'unknown', 'TRANSPORT'));
  root.handlers.fault(new Error('Root port closed'));
  await assert.rejects(engine.prompt(engine.root, 'never retarget'), /Root port closed/u);
  await assert.rejects(engine.close(), /writer retained/u);
  assert.equal(runtimes.length, 1);
  assert.equal(log.includes('storage-close'), false);
});

await test('Manager Worker uses the Host epoch and returns a ticket without exiting or unlocking', async (t) => {
  const { launch: options } = fixture(t);
  const epoch = randomUUID();
  const faults: Error[] = [];
  const storage = startStorage(epoch, (error) => faults.push(error));
  await storage.ready;
  const { port1, port2: rootPort } = new MessageChannel();
  const log: string[] = [];
  port1.once('message', (identity: Parameters<typeof agentWorkerEpoch>[0] & { type: string }) => {
    assert.equal(identity.type, ROOT_BOOTSTRAP);
    assert.equal(identity.epoch, epoch);
    const runtime = new Runtime(
      {
        event: (event) => {
          peer.emit('agent', event);
        },
        tool: () => assert.fail('Unexpected test tool call'),
        fault: (error) => assert.fail(error),
      },
      identity.generation,
      log,
    );
    const peer: RpcPeer = new RpcPeer(port1, agentWorkerEpoch(identity), {
      request(op, value) {
        switch (op) {
          case 'prepare':
            return runtime.prepare(value as AgentPrepare);
          case 'activate':
            return runtime.activate();
          case 'position':
            return runtime.position();
          case 'admit':
            return runtime.admit(value as AgentInput);
          case 'steer':
            return runtime.steer(value as AgentInput);
          case 'abort':
            return runtime.abort();
          case 'close':
            return runtime.close();
          default:
            assert.fail(`Unexpected root request ${op}`);
        }
      },
    });
  });
  const events: DokanaEvent[] = [];
  const manager = startManagerWorker(
    { ...options, epoch, profiles: [childRole] },
    { businessPort: storage.businessPort, rootPort },
    { onFault: (error) => faults.push(error), onEvent: (event) => events.push(event) },
  );
  let finalized = false;
  try {
    const { root, engineEpoch } = await manager.ready;
    assert.equal(engineEpoch, epoch);
    const receipt = await manager.submit({
      mode: 'prompt',
      requestId: 'launch',
      sessionId: root,
      text: 'accepted',
    });
    assert.equal((await manager.inspect()).runs[0]?.runId, receipt.runId);
    const steer = {
      mode: 'steer' as const,
      requestId: 'steer',
      sessionId: root,
      text: 'steer',
      expectedRunId: receipt.runId,
      expectedGeneration: receipt.generation,
    };
    await assert.rejects(manager.submit({ ...steer, expectedGeneration: receipt.generation + 1 }), {
      code: 'STALE_RUN',
    });
    assert.deepEqual(await manager.submit(steer), {
      ...receipt,
      requestId: 'steer',
      disposition: 'steered',
    });
    const closing = manager.close();
    assert.equal(manager.close(), closing);
    const ticket = await closing;
    assert.equal(log.at(-1), 'runtime-close');
    assert.ok(events.some((event) => event.type === 'run_end' && event.runId === receipt.runId));
    await assert.rejects(openDokana({ ...options, profile: () => childRole }), /locked/u);
    await assert.rejects(manager.inspect(), { code: 'DENIED' }); // Still serving RPC.
    await storage.finalize(ticket);
    finalized = true;
    assert.equal(await manager.terminate(), await manager.exited);
    assert.deepEqual(faults, []);
    await (await openDokana({ ...options, entry: childRole, profile: () => childRole })).close();
  } finally {
    port1.close();
    if (!finalized) await storage.finalize(await manager.close());
    await manager.terminate();
  }
});

await test('Manager startup rejection can still return a proven release ticket', async (t) => {
  const { launch: options } = fixture(t);
  const epoch = randomUUID();
  const storage = startStorage(epoch, (error) => assert.fail(error));
  await storage.ready;
  const { port1, port2: rootPort } = new MessageChannel();
  const manager = startManagerWorker(
    { ...options, workspace: join(options.workspace, 'missing'), epoch, profiles: [] },
    { businessPort: storage.businessPort, rootPort },
  );
  try {
    await assert.rejects(manager.ready, /ENOENT/u);
    await storage.finalize(await manager.close());
  } finally {
    port1.close();
    await manager.terminate();
  }
});

await test('Manager can be terminated independently of a blocked startup', async (t) => {
  const { launch: options } = fixture(t);
  const business = new MessageChannel();
  const root = new MessageChannel();
  const faults: Error[] = [];
  const manager = startManagerWorker(
    { ...options, epoch: randomUUID(), profiles: [] },
    { businessPort: business.port2, rootPort: root.port2 },
    { onFault: (error) => faults.push(error) },
  );
  try {
    const exit = manager.terminate();
    await assert.rejects(manager.ready, { code: 'MANAGER_TERMINATED' });
    await assert.rejects(manager.close(), { code: 'CLOSED' });
    assert.equal(await exit, await manager.exited);
    assert.deepEqual(faults, []);
  } finally {
    business.port1.close();
    root.port1.close();
    await manager.terminate();
  }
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
