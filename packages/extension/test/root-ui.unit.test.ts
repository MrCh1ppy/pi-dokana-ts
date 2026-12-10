import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { SettingsManager } from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { agentMessage, messageId, sessionId } from '@dokana/engine';
import type { Change, Delivery, Letter } from '@dokana/engine';
import dokana from '@dokana/extension';

const root = sessionId('root');
const child = sessionId('child');

function review(id: string, recipient = root): Extract<Change, { type: 'message' }> {
  return { type: 'message', sessionId: recipient, messageId: messageId(id), state: 'needs_review' };
}

function letter(event: ReturnType<typeof review>): Letter {
  return {
    id: event.messageId,
    from: child,
    to: event.sessionId,
    text: 'mail',
    seq: 1,
    kind: 'send',
    trigger: null,
    retryOf: null,
    state: event.state,
    anchor: null,
    reason: null,
    acceptedLeaf: null,
    attemptFile: null,
    attemptPi: null,
    resultId: null,
  };
}

function fakeEngine(messages: Letter[] = [], recovery?: Change) {
  let listener: ((event: Change) => void) | undefined;
  const emit = (event: Change) => listener?.(event);
  if (recovery) queueMicrotask(() => emit(recovery));
  return {
    emit,
    branch: null,
    controls: { spawn: () => child, send: () => Promise.resolve(), stop: () => Promise.resolve() },
    rootObserved: test.mock.fn((_message: Delivery) => undefined),
    rootSettled: test.mock.fn((..._args: unknown[]) => undefined),
    snapshot: test.mock.fn(() => ({ sessions: [], messages, busy: [] })),
    decide: () => undefined,
    close: () => Promise.resolve(),
    subscribe(fn: (event: Change) => void) {
      listener = fn;
      return () => {
        listener = undefined;
      };
    },
  };
}

function harness(t: TestContext, makeEngine: () => ReturnType<typeof fakeEngine>, hasUI = true) {
  const dir = mkdtempSync(join(tmpdir(), 'dokana-extension-'));
  const originalEnv = process.env;
  t.after(() => {
    process.env = originalEnv;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env = {
    ...originalEnv,
    PI_CODING_AGENT_DIR: dir,
    PI_DOKANA_AGENT_DIR: dir,
    PI_DOKANA_STATE_DIR: dir,
  };
  delete process.env['PI_DOKANA_ASSETS'];
  delete process.env['PI_DOKANA_CONFIG'];
  t.mock.method(SettingsManager, 'create', () => SettingsManager.inMemory({ steeringMode: 'all' }));
  type Handler = (event: object, ctx: ExtensionContext) => unknown;
  const handlers = new Map<string, Handler>();
  const warnings: string[] = [];
  const published: unknown[] = [];
  const pi = {
    on: (name: string, handler: Handler) => handlers.set(name, handler),
    registerTool: () => undefined,
    registerCommand: () => undefined,
    setActiveTools: () => undefined,
    setModel: () => Promise.resolve(true),
    setThinkingLevel: () => undefined,
    events: { emit: (_channel: string, event: unknown) => published.push(event) },
  } as unknown as ExtensionAPI;
  const ctx = {
    cwd: dir,
    hasUI,
    isProjectTrusted: () => true,
    modelRegistry: { find: (provider: string, id: string) => ({ provider, id }) },
    sessionManager: {
      getSessionFile: () => join(dir, 'unused.jsonl'),
      getSessionId: () => root,
      getEntries: () => [],
    },
    ui: {
      notify(text: string, type?: string) {
        if (type === 'error') throw new Error(text);
        if (type === 'warning') warnings.push(text);
      },
    },
  } as unknown as ExtensionContext;
  dokana(pi, makeEngine);
  const dispatch = (type: string, payload = {}) => handlers.get(type)?.({ type, ...payload }, ctx);
  return { dispatch, warnings, published };
}

await test('root settlement dispatch ignores model errors and aborts but fences stale or duplicate runs', async (t) => {
  const engine = fakeEngine();
  const { dispatch } = harness(t, () => engine, false);
  // Use the production handlers for both outcomes, not a stand-alone settlement predicate.
  await dispatch('session_start');
  const delivery = { id: messageId('mail'), from: child, to: root, text: 'mail' };
  const custom = { role: 'custom', ...agentMessage(delivery) };
  for (const [index, stopReason] of ['error', 'aborted'].entries()) {
    await dispatch('agent_start');
    await dispatch('message_start', { message: custom });
    await dispatch('message_end', { message: { role: 'assistant', stopReason, content: [] } });
    await dispatch('agent_end');
    assert.equal(engine.rootSettled.mock.callCount(), index);
    await dispatch('agent_settled', { aborted: stopReason === 'aborted' });
    await dispatch('agent_settled', { aborted: false });
  }
  assert.deepEqual(
    engine.rootObserved.mock.calls.map(({ arguments: args }) => args),
    [[delivery], [delivery]],
  );
  assert.deepEqual(
    engine.rootSettled.mock.calls.map(({ arguments: args }) => args),
    [[], []],
  );
});

await test('binding summarizes history and queued recovery once; live review transitions do not query', async (t) => {
  const historical = review('historical');
  const recovered = review('recovered', child);
  const next = fakeEngine([letter(historical)]);
  let first: ReturnType<typeof fakeEngine> | undefined;
  const { dispatch, warnings, published } = harness(t, () => {
    if (first) return next;
    first = fakeEngine([letter(historical), letter(recovered)], recovered);
    return first;
  });
  await dispatch('session_start');
  assert.ok(first);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0] ?? '', /2 .*need review.*affected recipients.*\/dokana inspect/u);
  assert.ok(published.some((event) => (event as { data: unknown }).data === recovered));

  const liveRoot = review('live-root');
  const liveChild = review('live-child', child);
  first.emit({ ...liveRoot, state: 'pending' });
  first.emit({ ...review('ordinary'), state: 'done' });
  assert.equal(warnings.length, 1);
  assert.equal(first.snapshot.mock.callCount(), 1);
  first.emit(liveRoot);
  first.emit(liveRoot);
  first.emit(liveChild);
  first.emit({ ...liveRoot, state: 'abandoned' });
  first.emit(liveRoot);
  assert.equal(warnings.length, 4);
  assert.match(warnings[1] ?? '', /live-root.*recipient root.*\/dokana inspect/u);
  assert.match(warnings[2] ?? '', /live-child.*recipient child.*\/dokana inspect/u);
  assert.equal(warnings[3], warnings[1]);
  assert.equal(first.snapshot.mock.callCount(), 1);

  await dispatch('agent_start');
  await dispatch('session_tree');
  assert.match(warnings[4] ?? '', /1 .*need review/u);
  const before = published.length;
  first.emit(review('stale'));
  await dispatch('message_start', {
    message: { role: 'custom', ...agentMessage(letter(historical)) },
  });
  await dispatch('agent_settled', { aborted: false });
  assert.equal(warnings.length, 5);
  assert.equal(published.length, before);
  assert.equal(next.rootObserved.mock.callCount(), 0);
  assert.equal(first.rootSettled.mock.callCount(), 0);
  assert.equal(next.rootSettled.mock.callCount(), 0);
  assert.equal(next.snapshot.mock.callCount(), 1);
});

await test('headless bindings forward events without review queries or warnings', async (t) => {
  const engine = fakeEngine();
  const { dispatch, warnings, published } = harness(t, () => engine, false);
  await dispatch('session_start');
  const event = review('headless');
  engine.emit(event);
  assert.deepEqual(warnings, []);
  assert.equal(engine.snapshot.mock.callCount(), 0);
  assert.deepEqual(published.at(-1), { type: 'message', data: event, pid: process.pid });
});

await test('a failed review baseline warns without dropping the binding', async (t) => {
  const engine = fakeEngine();
  engine.snapshot.mock.mockImplementation(() => {
    throw new Error('snapshot unavailable');
  });
  const { dispatch, warnings } = harness(t, () => engine);
  await dispatch('session_start');
  assert.match(warnings[0] ?? '', /could not check.*\/dokana inspect/u);
  engine.emit(review('still-bound'));
  assert.equal(warnings.length, 2);
  assert.match(warnings[1] ?? '', /still-bound/u);
  await dispatch('agent_start');
  await dispatch('agent_settled', { aborted: false });
  assert.equal(engine.rootSettled.mock.callCount(), 1);
  assert.equal(engine.snapshot.mock.callCount(), 1);
});
