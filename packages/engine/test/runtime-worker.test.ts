import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { MessageChannel, Worker } from 'node:worker_threads';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { messageId, sessionId, type RoleSpec } from '@dokana/engine';
import { AgentSessionRuntime } from '@earendil-works/pi-coding-agent';
import {
  attachMainRoot,
  createMainRootRuntime,
  type RuntimeBinding,
} from '../dist/host/main-root.js';
import { AgentWorkerClient, connectRootPeer } from '../dist/runtime/client.js';
import type { AgentEvent, AgentToolCall } from '../dist/runtime/protocol.js';
import { localModel } from './model.js';

const model = { provider: 'local', id: 'mock' };
const role: RoleSpec = {
  name: 'worker',
  prompt: 'trusted-worker-prompt',
  model,
  tools: [],
  capabilities: { spawnProfiles: [], sendMessageTo: [], stopChildren: false },
};

async function fixture(t: TestContext) {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'dokana-runtime-')));
  const agentDir = join(workspace, 'agent');
  const file = join(workspace, 'pi.jsonl');
  await mkdir(agentDir);
  t.after(() => rm(workspace, { recursive: true, force: true }));
  return { workspace, agentDir, file, role };
}

const inert = {
  event: () => assert.fail('unactivated worker emitted an agent event'),
  tool: () => assert.fail('worker unexpectedly requested a tool'),
  fault: (error: Error) => {
    assert.ifError(error);
  },
};

await test('Runtime prepare refuses SDK repair and marks a branch only after lock/selection', async (t) => {
  const options = await fixture(t);
  const worker = new AgentWorkerClient(randomUUID(), inert);
  t.after(() => worker.close());
  const pi = sessionId(randomUUID());
  const timestamp = new Date().toISOString();
  const header = { type: 'session', version: 3, cwd: options.workspace, id: pi, timestamp };
  const prefix = `${JSON.stringify(header)}\n`;
  await assert.rejects(worker.prepare({ ...options, mode: 'existing' }), /ENOENT/u);
  for (const invalid of [
    '',
    JSON.stringify(header),
    `${JSON.stringify({ ...header, version: 2 })}\n`,
    `${prefix}{"type":"custom"`,
    `${prefix}0\n`,
    `${prefix}${JSON.stringify({ type: 'custom', id: 'bad', parentId: 'missing', timestamp })}\n`,
  ]) {
    await writeFile(options.file, invalid);
    await assert.rejects(worker.prepare({ ...options, mode: 'existing' }));
    await assert.rejects(worker.prepare({ ...options, mode: 'new' }), /EEXIST/u);
    assert.equal(await readFile(options.file, 'utf8'), invalid);
  }
  const line = (id: string, parentId: string | null) =>
    `${JSON.stringify({
      type: 'custom',
      customType: 'legacy',
      id,
      parentId,
      timestamp,
    })}\n`;
  const old = prefix + line('initial', null) + line('physical-tip', 'initial');
  await writeFile(options.file, old);
  const prepared = await worker.prepare({ ...options, mode: 'existing', leaf: 'initial' });
  assert.equal(prepared.pi, pi);
  assert.ok(prepared.branch);
  assert.equal(prepared.leaf, prepared.branch);
  const bytes = await readFile(options.file);
  assert.equal(bytes.length, prepared.prefix);
  assert.ok(bytes.toString().startsWith(old));
  const last = JSON.parse(bytes.toString().trimEnd().split('\n').at(-1) ?? '{}') as {
    parentId?: string;
  };
  assert.equal(last.parentId, 'initial');
  await worker.close();

  const resumed = new AgentWorkerClient(randomUUID(), inert);
  try {
    assert.deepEqual(await resumed.prepare({ ...options, mode: 'existing' }), prepared);
  } finally {
    await resumed.close();
  }
});

await test('Worker admits without waiting for the model, steers in the same run, and proves observations', async (t) => {
  const options = await fixture(t);
  const entered = Promise.withResolvers<undefined>();
  const reply = Promise.withResolvers<undefined>();
  const toolEntered = Promise.withResolvers<AgentToolCall>();
  const toolResult = Promise.withResolvers<string>();
  const failure = Promise.withResolvers<never>();
  void failure.promise.catch(() => undefined);
  // Fail each awaited milestone promptly even if a callback assertion aborted its emitter.
  const check = <T>(p: Promise<T>) => Promise.race([p, failure.promise]);
  const idle = Promise.withResolvers<undefined>();
  const events: AgentEvent[] = [];
  let calls = 0;
  const server = await localModel(
    options.agentDir,
    async (payload) => {
      calls++;
      const first = payload.messages[0];
      assert.equal(first?.role, 'system');
      assert.match(String(first.content), /trusted-worker-prompt/u);
      assert.doesNotMatch(String(first.content), /untrusted-marker/u);
      assert.deepEqual(
        payload.tools.map((tool) => tool.function.name),
        ['spawn_agent'],
      );
      if (calls === 1) {
        assert.match(JSON.stringify(payload.messages), /start literal/u);
        entered.resolve(undefined);
        await reply.promise;
        return { name: 'spawn_agent', args: { profile: 'child', message: 'delegated text' } };
      }
      assert.equal(calls, 2);
      assert.match(JSON.stringify(payload.messages), /steer literal/u);
      assert.match(JSON.stringify(payload.messages), /queued mail/u);
      assert.match(JSON.stringify(payload.messages), /child-address/u);
      return 'final body';
    },
    failure.reject,
  );
  const worker = new AgentWorkerClient(randomUUID(), {
    event(event) {
      events.push(event);
      if (event.type === 'idle') idle.resolve(undefined);
    },
    tool(call) {
      toolEntered.resolve(call);
      return toolResult.promise;
    },
    fault: failure.reject,
  });
  t.after(async () => {
    reply.resolve(undefined);
    toolResult.resolve('child-address');
    server.close();
    await worker.close();
  });
  await mkdir(join(options.workspace, '.pi'));
  await writeFile(
    join(options.workspace, '.pi', 'settings.json'),
    JSON.stringify({ defaultTools: ['bash'] }),
  );
  await writeFile(join(options.workspace, '.pi', 'SYSTEM.md'), 'untrusted-marker');
  const prepared = await worker.prepare({
    ...options,
    mode: 'new',
    role: {
      ...role,
      capabilities: { ...role.capabilities, spawnProfiles: ['child'] },
    },
  });
  assert.ok(prepared.prefix);
  assert.equal(prepared.leaf, null);
  assert.equal(prepared.branch, null);
  await assert.rejects(
    worker.admit({ runId: 'not-active', kind: 'user', text: 'bad' }),
    /not activated/u,
  );
  await worker.activate({ id: prepared.pi });
  assert.ok((await worker.position()).leaf);
  const runId = 'first-run';
  await check(worker.admit({ runId, kind: 'user', text: 'start literal' }));
  await check(entered.promise);
  await assert.rejects(
    worker.admit({ runId: 'wrong-run', kind: 'user', text: 'no' }),
    /unavailable/u,
  );
  reply.resolve(undefined);
  const tool = await check(toolEntered.promise);
  assert.deepEqual(tool, {
    type: 'spawn',
    callId: tool.callId,
    profile: 'child',
    message: 'delegated text',
    runId,
  });
  await worker.steer({ runId, kind: 'user', text: 'steer literal' });
  const message = {
    id: messageId('d-1'),
    from: sessionId('from'),
    to: prepared.pi,
    text: 'queued mail',
  };
  await worker.steer({ runId, kind: 'mail', message });
  toolResult.resolve('child-address');
  await check(idle.promise);
  assert.deepEqual(
    events.map((e) => e.runId),
    events.map(() => runId),
  );
  assert.equal(events.filter((e) => e.type === 'started').length, 1);
  assert.equal(events.filter((e) => e.type === 'idle').length, 1);
  assert.ok(events.some((e) => e.type === 'tool_start' && e.callId === tool.callId));
  assert.ok(
    events.some(
      (e) => e.type === 'tool_end' && e.callId === tool.callId && !e.isError && !('result' in e),
    ),
  );
  const textIndex = events.findIndex((e) => e.type === 'text' && e.delta.includes('final body'));
  assert.ok(textIndex >= 0 && textIndex < events.findIndex((e) => e.type === 'settled'));
  const observed = events.find((e) => e.type === 'observed');
  assert.ok(observed);
  assert.deepEqual(observed.message, message);
  const bytes = await readFile(options.file);
  assert.ok(observed.point.prefix);
  assert.match(bytes.subarray(0, observed.point.prefix).toString(), /"id":"d-1"/u);
  const settled = events.find((e) => e.type === 'settled');
  assert.ok(settled);
  assert.equal(settled.body, 'final body');
  assert.equal(settled.point.prefix, bytes.length);
  assert.deepEqual(await worker.position(), settled.point);
  await assert.rejects(worker.steer({ runId, kind: 'user', text: 'too late' }), /No matching run/u);
});

await test('graceful close drains already persisted mail and emits cancelled settlement', async (t) => {
  const options = await fixture(t);
  const pending = Promise.withResolvers<undefined>();
  const reply = Promise.withResolvers<undefined>();
  const events: AgentEvent[] = [];
  const server = await localModel(
    options.agentDir,
    async () => {
      pending.resolve(undefined);
      await reply.promise;
      return 'not used';
    },
    assert.ifError,
  );
  const worker = new AgentWorkerClient(randomUUID(), {
    ...inert,
    event: (event) => events.push(event),
  });
  t.after(async () => {
    reply.resolve(undefined);
    server.close();
    await worker.close();
  });
  const point = await worker.prepare({ ...options, mode: 'new' });
  const child = sessionId('address-not-pi');
  const parent = sessionId('parent');
  await worker.activate({ id: child, parent });
  const message = { id: messageId('mail-close'), from: parent, to: child, text: 'cause one turn' };
  await worker.admit({ runId: 'child-run', kind: 'mail', message });
  await pending.promise;
  await worker.close();
  assert.deepEqual(events.find((event) => event.type === 'observed')?.message, message);
  const settled = events.find((event) => event.type === 'settled');
  assert.ok(settled);
  assert.equal(settled.point.pi, point.pi);
  assert.equal(settled.aborted, true);
  assert.equal(events.at(-1)?.type, 'idle');
  await assert.rejects(worker.position(), /unavailable/u);
});

function workerThread(client: AgentWorkerClient): Worker {
  // Observe Node lifecycle independently of the client, without a production test hook.
  return (client as unknown as { worker: Worker }).worker;
}

await test('a replaced locked JSONL faults its generation and real exit is not a graceful close', async (t) => {
  const options = await fixture(t);
  const fault = Promise.withResolvers<Error>();
  const worker = new AgentWorkerClient(randomUUID(), { ...inert, fault: fault.resolve });
  t.after(() => worker.close().catch(() => undefined));
  const exited = new Promise<number>((resolve) => {
    workerThread(worker).once('exit', resolve);
  });
  await worker.prepare({ ...options, mode: 'new' });
  await rename(options.file, `${options.file}.orig`);
  await writeFile(options.file, 'replacement file');
  await assert.rejects(worker.position());
  assert.match((await fault.promise).message, /port error|exited/u);
  await exited;
  await assert.rejects(worker.close(), { outcome: 'unknown', code: 'RUNTIME_EXITED' });
});

await test('real exit rejects a pending RPC as unknown and retire does not force termination', async (t) => {
  const options = await fixture(t);
  const fault = Promise.withResolvers<Error>();
  const worker = new AgentWorkerClient(randomUUID(), { ...inert, fault: fault.resolve });
  t.after(() => worker.close().catch(() => undefined));
  await worker.prepare({ ...options, mode: 'new' });
  const thread = workerThread(worker);
  const exits = once(thread, 'exit');
  const terminate = t.mock.method(thread, 'terminate');
  t.mock.method(thread, 'postMessage', () => {
    // The call is already pending in RpcPeer when it tries to post the request.
    void thread.terminate();
  });
  await assert.rejects(worker.position(), { outcome: 'unknown', code: 'TRANSPORT' });
  await exits;
  assert.match((await fault.promise).message, /worker exited/u);
  await assert.rejects(worker.close(), { outcome: 'unknown', code: 'RUNTIME_EXITED' });
  assert.equal(
    terminate.mock.callCount(),
    1,
    'only the external exit injection terminated the thread',
  );
});

await test('explicit close failure remains forced after the termination it causes', async (t) => {
  const worker = new AgentWorkerClient(randomUUID(), inert);
  const thread = workerThread(worker);
  const exits = once(thread, 'exit');
  const terminate = t.mock.method(thread, 'terminate');
  t.mock.method(thread, 'postMessage', () => {
    throw new Error('synthetic undispatched close');
  });
  await assert.rejects(worker.close(), { outcome: 'unknown', code: 'CLOSE_FORCED' });
  await exits;
  assert.equal(terminate.mock.callCount(), 1);
  await assert.rejects(worker.close(), { outcome: 'unknown', code: 'CLOSE_FORCED' });
});

await test('main root awaits local binding of the same controlled Pi session before activate ACK', async (t) => {
  const options = await fixture(t);
  const binding = Promise.withResolvers<RuntimeBinding>();
  const mounted = Promise.withResolvers<undefined>();
  const idle = Promise.withResolvers<undefined>();
  const sdkEvents: string[] = [];
  const events: AgentEvent[] = [];
  const lifecycle: string[] = [];
  const server = await localModel(
    options.agentDir,
    (payload) => {
      assert.match(JSON.stringify(payload.messages), /trusted-worker-prompt/u);
      assert.doesNotMatch(JSON.stringify(payload.messages), /untrusted-marker/u);
      assert.deepEqual(payload.tools, undefined);
      return 'main root answer';
    },
    assert.ifError,
  );
  const identity = { epoch: randomUUID(), generation: '17' };
  let unsubscribe: (() => void) | undefined;
  const root = createMainRootRuntime(
    identity,
    {
      ...inert,
      event(event) {
        events.push(event);
        if (event.type === 'idle') idle.resolve(undefined);
      },
    },
    {
      bind(value) {
        unsubscribe = value.runtime.session.subscribe((event) => sdkEvents.push(event.type));
        binding.resolve(value);
        return mounted.promise;
      },
      gate: () => {
        lifecycle.push('gate');
      },
      cleanup() {
        lifecycle.push('cleanup');
        unsubscribe?.();
      },
    },
  );
  t.after(async () => {
    server.close();
    await root.cleanup();
  });
  await mkdir(join(options.workspace, '.pi'));
  await writeFile(join(options.workspace, '.pi', 'SYSTEM.md'), 'untrusted-marker');
  const prepared = await root.peer.prepare({ ...options, mode: 'new' });
  await assert.rejects(root.peer.activate({ id: prepared.pi, parent: sessionId('parent') }), {
    code: 'IDENTITY',
  });
  const activation = root.peer.activate({ id: prepared.pi }).then(() => {
    lifecycle.push('ack');
  });
  const { runtime, ...boundIdentity } = await binding.promise;
  assert.deepEqual(boundIdentity, { ...identity, id: prepared.pi });
  assert.ok(runtime instanceof AgentSessionRuntime);
  assert.equal(runtime.session.sessionManager.getSessionFile(), options.file);
  assert.equal(runtime.services.settingsManager, runtime.session.settingsManager);
  assert.equal(runtime.services.modelRuntime, runtime.session.modelRuntime);
  const input = { runId: 'main-run', kind: 'user', text: 'literal input' } as const;
  await assert.rejects(root.peer.admit(input), /not activated/u);
  assert.deepEqual(lifecycle, []);
  mounted.resolve(undefined);
  await activation;
  await root.peer.admit(input);
  await idle.promise;
  assert.ok(sdkEvents.includes('agent_settled'));
  assert.equal(events.find((event) => event.type === 'settled')?.body, 'main root answer');
  assert.equal((await root.peer.position()).leaf, runtime.session.sessionManager.getLeafId());
  await root.peer.close();
  await root.cleanup();
  assert.deepEqual(lifecycle, ['ack', 'gate', 'cleanup']);
});

await test('main root faults close the channel and revoke an unfinished bind without simulating Worker exit', async (t) => {
  const options = await fixture(t);
  const server = await localModel(options.agentDir, () => 'not used', assert.ifError);
  t.after(() => {
    server.close();
  });
  const binding = Promise.withResolvers<AbortSignal>();
  const mount = Promise.withResolvers<undefined>();
  const fault = Promise.withResolvers<Error>();
  const lifecycle: string[] = [];
  const root = createMainRootRuntime(
    { epoch: randomUUID(), generation: '23' },
    { ...inert, fault: fault.resolve },
    {
      bind(_binding, signal) {
        binding.resolve(signal);
        return mount.promise;
      },
      gate: () => {
        lifecycle.push('gate');
      },
      cleanup: () => {
        lifecycle.push('cleanup');
      },
    },
  );
  t.after(async () => {
    mount.resolve(undefined);
    await root.cleanup();
  });
  const prepared = await root.peer.prepare({ ...options, mode: 'new' });
  const activation = assert.rejects(root.peer.activate({ id: prepared.pi }), {
    outcome: 'unknown',
    code: 'TRANSPORT',
  });
  const signal = await binding.promise;
  await rename(options.file, `${options.file}.orig`);
  await writeFile(options.file, 'replacement file');
  await assert.rejects(root.peer.position(), { outcome: 'unknown', code: 'TRANSPORT' });
  await activation;
  assert.match((await fault.promise).message, /port closed/u);
  assert.equal(signal.aborted, true);
  await root.peer.close();
  await root.cleanup();
  assert.deepEqual(lifecycle, ['gate', 'cleanup']);
  await assert.rejects(root.peer.position(), { code: 'CLOSED' });
});

await test('transferred root port binds on Host and acknowledges close only after local disposal', async (t) => {
  const options = await fixture(t);
  const server = await localModel(options.agentDir, () => 'not used', assert.ifError);
  const { port1, port2 } = new MessageChannel();
  const identity = { epoch: randomUUID(), generation: '42' };
  const binding = Promise.withResolvers<RuntimeBinding>();
  const mount = Promise.withResolvers<undefined>();
  const cleaning = Promise.withResolvers<undefined>();
  const cleaned = Promise.withResolvers<undefined>();
  const lifecycle: string[] = [];
  const hostFaults: Error[] = [];
  const host = attachMainRoot(
    port1,
    identity.epoch,
    {
      bind(value) {
        binding.resolve(value);
        return mount.promise;
      },
      gate() {
        lifecycle.push('gate');
      },
      async cleanup() {
        lifecycle.push('cleanup');
        cleaning.resolve(undefined);
        await cleaned.promise;
      },
    },
    (error) => {
      hostFaults.push(error);
    },
  );
  const manager = new Worker(
    `
    const { parentPort, workerData } = require('node:worker_threads');
    const { port, identity, moduleURL, options } = workerData;
    (async () => {
      const { connectRootPeer } = await import(moduleURL);
      const unexpected = (error) => { throw new Error(String(error)); };
      const peer = connectRootPeer(port, identity, { event: unexpected, tool: unexpected, fault: unexpected });
      const prepared = await peer.prepare({ ...options, mode: 'new' });
      await peer.activate({ id: prepared.pi });
      parentPort.postMessage('activated');
      await peer.close();
      parentPort.postMessage('disposed');
    })().catch((error) => { setImmediate(() => { throw error; }); });
  `,
    {
      eval: true,
      workerData: {
        port: port2,
        identity,
        options,
        moduleURL: new URL('../dist/runtime/client.js', import.meta.url).href,
      },
      transferList: [port2],
    },
  );
  t.after(async () => {
    mount.resolve(undefined);
    cleaned.resolve(undefined);
    server.close();
    await host.cleanup();
    await manager.terminate();
  });
  const messages: unknown[] = [];
  manager.on('message', (message: unknown) => {
    messages.push(message);
  });
  const activated = once(manager, 'message');
  const exited = once(manager, 'exit');
  const { runtime, ...actualIdentity } = await binding.promise;
  assert.ok(runtime instanceof AgentSessionRuntime);
  assert.deepEqual(actualIdentity, {
    ...identity,
    id: runtime.session.sessionManager.getSessionId(),
  });
  assert.deepEqual(messages, []);
  mount.resolve(undefined);
  await cleaning.promise;
  let disposed = false;
  void host.disposed.then(() => {
    disposed = true;
  });
  assert.deepEqual(await activated, ['activated']);
  assert.deepEqual(messages, ['activated']);
  assert.equal(disposed, false);
  cleaned.resolve(undefined);
  await host.disposed;
  assert.deepEqual(await exited, [0]);
  assert.deepEqual(messages, ['activated', 'disposed']);
  assert.deepEqual(lifecycle, ['gate', 'cleanup']);
  assert.deepEqual(hostFaults, []);
});

await test('root bootstrap rejects the wrong epoch without opening a session', async () => {
  const { port1, port2 } = new MessageChannel();
  const fault = Promise.withResolvers<Error>();
  const host = attachMainRoot(
    port1,
    'expected',
    {
      bind: () => assert.fail('wrong epoch reached bind'),
      gate: () => undefined,
      cleanup: () => assert.fail('nothing was mounted'),
    },
    fault.resolve,
  );
  const peer = connectRootPeer(port2, { epoch: 'wrong', generation: '42' }, inert);
  await assert.rejects(peer.position(), { outcome: 'unknown', code: 'TRANSPORT' });
  assert.match((await fault.promise).message, /bootstrap epoch/u);
  await host.disposed;
  await assert.rejects(peer.close(), { code: 'TRANSPORT' });
});
