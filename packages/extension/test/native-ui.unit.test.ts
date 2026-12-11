import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { messageId, sessionId, type DokanaEvent } from '@dokana/engine';
import {
  AgentSessionRuntime,
  SessionManager,
  SettingsManager,
  createAgentSessionFromServices,
  createAgentSessionServices,
} from '@earendil-works/pi-coding-agent';
import { runNativeUI } from '../dist/native-ui.js';

type Start = NonNullable<Parameters<typeof runNativeUI>[2]>;
type Host = ReturnType<Start>;
type Hooks = Parameters<Start>[1];

const root = sessionId('test-root');
const epoch = 'test-epoch';
const ready = { root, branch: null, engineEpoch: epoch };
const inspect = { engineEpoch: epoch, sequence: 0, sessions: [], messages: [], busy: [], runs: [] };
const role = {
  name: 'jester',
  prompt: 'test role',
  tools: [],
  capabilities: { spawnProfiles: [], sendMessageTo: [], stopChildren: false },
} as const;

class TestTerminal {
  columns = 120;
  rows = 52;
  kittyProtocolActive = false;
  input?: (data: string) => void;
  output = '';
  stopped = 0;
  start(input: (data: string) => void) {
    this.input = input;
  }
  stop() {
    this.stopped++;
  }
  enter(text: string) {
    assert.ok(this.input);
    this.input(`\x1b[200~${text}\x1b[201~`);
    this.input('\r');
  }
  async expect(text: string) {
    for (let i = 0; i < 150 && !this.output.includes(text); i++) await delay(10);
    assert.ok(this.output.includes(text), `Missing terminal output: ${text}`);
  }
  write(data: string) {
    this.output += data;
  }
  noop = () => {
    // Only text writes and terminal teardown are observed by this test.
  };
  hideCursor = this.noop;
  showCursor = this.noop;
  setTitle = this.noop;
  setProgress = this.noop;
  setProgramStatus = this.noop;
  moveBy = this.noop;
  clearLine = this.noop;
  clearFromCursor = this.noop;
  clearScreen = this.noop;
  async drainInput() {
    await Promise.resolve();
  }
}

function fakeHost(hooks: Hooks) {
  const started = Promise.withResolvers<typeof ready>();
  const closed = Promise.withResolvers<undefined>();
  const fatal = Promise.withResolvers<Awaited<Host['fatal']>>();
  const submit = test.mock.fn<Host['client']['submit']>(async (input) => {
    await Promise.resolve();
    return {
      ...input,
      runId: 'run',
      generation: 7,
      disposition: input.mode === 'prompt' ? 'started' : 'steered',
    };
  });
  const close = test.mock.fn(async () => {
    hooks.gate();
    await hooks.cleanup();
    closed.resolve(undefined);
  });
  const interrupt = test.mock.fn<Host['client']['interrupt']>(() => Promise.resolve());
  const decide = test.mock.fn<Host['client']['decide']>(() =>
    Promise.resolve(messageId('replacement')),
  );
  const host: Host = {
    engineEpoch: epoch,
    ownership: 'open',
    ready: started.promise,
    closePromise: closed.promise,
    fatal: fatal.promise,
    close,
    client: {
      submit,
      interrupt,
      decide,
      inspect: () => Promise.resolve(inspect),
      prompt: () => assert.fail('legacy prompt'),
      subscribe: () => assert.fail('use startup onEvent'),
    },
  };
  return { host, started, closed, fatal, submit, interrupt, decide, close };
}

await test(
  'mount actual runtime before ready, route root actions and keep UI feedback out of Pi history',
  { timeout: 10_000 },
  async (t) => {
    const path = await mkdtemp(join(tmpdir(), 'dokana-native-unit-'));
    t.after(() => rm(path, { recursive: true, force: true }));
    const services = await createAgentSessionServices({
      cwd: path,
      agentDir: path,
      settingsManager: SettingsManager.inMemory({ hideThinkingBlock: false }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
      },
    });
    const sessionManager = SessionManager.inMemory(path);
    sessionManager.appendMessage({
      role: 'user',
      content: 'native history',
      timestamp: Date.now(),
    });
    sessionManager.appendMessage({
      role: 'assistant',
      api: 'openai-completions',
      provider: 'fixture',
      model: 'fixture',
      content: [
        { type: 'thinking', thinking: 'native thinking replay' },
        { type: 'toolCall', id: 'fixture-call', name: 'fixture-tool', arguments: {} },
      ],
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: 'toolUse',
      timestamp: Date.now(),
    });
    sessionManager.appendMessage({
      role: 'toolResult',
      toolCallId: 'fixture-call',
      toolName: 'fixture-tool',
      content: [{ type: 'text', text: 'native tool result replay' }],
      isError: false,
      timestamp: Date.now(),
    });
    const { session } = await createAgentSessionFromServices({
      services,
      sessionManager,
      noTools: 'all',
    });
    t.after(() => {
      session.dispose();
    });
    const runtime = new AgentSessionRuntime(session, services, () =>
      assert.fail('replace runtime'),
    );
    const terminal = new TestTerminal();
    const acquired = Promise.withResolvers<{
      hooks: Hooks;
      fixture: ReturnType<typeof fakeHost>;
    }>();
    const options = {
      workspace: path,
      state: path,
      agentDir: path,
      sessionDir: path,
      entry: role,
      profiles: [role],
    };
    const exit = runNativeUI(options, { terminal, tuiMode: 'regular' }, (_options, hooks) => {
      const fixture = fakeHost(hooks);
      acquired.resolve({ hooks, fixture });
      return fixture.host;
    });
    const { hooks, fixture } = await acquired.promise;
    await hooks.bind(
      { id: root, epoch, generation: 'root-generation', runtime },
      new AbortController().signal,
    );
    terminal.enter('pre-ready ignored');
    await terminal.expect('native history');
    await terminal.expect('native thinking replay');
    await terminal.expect('native tool result replay');
    assert.equal(fixture.submit.mock.callCount(), 0);
    fixture.started.resolve(ready);
    await terminal.expect('Dokana ready: jester');

    terminal.enter('literal request');
    const run = { sessionId: root, generation: 7, runId: 'run', engineEpoch: epoch };
    hooks.onEvent?.({ ...run, type: 'run_start', sequence: 1 });
    terminal.enter('/steer keep going');
    terminal.enter('/abort');
    const failure = {
      ...run,
      type: 'run_end',
      sequence: 2,
      outcome: 'failed',
      reason: 'No model selected',
    } as const satisfies DokanaEvent;
    hooks.onEvent?.(failure);
    await terminal.expect('No model selected');
    const before = terminal.output;
    hooks.onEvent?.(failure);
    await delay(20);
    assert.equal(terminal.output, before);
    terminal.enter('/steer stale');
    await terminal.expect('No matching run available to steer');
    terminal.enter('still running after failure');

    // The real SDK subscription displays delivery, without the adapter sending one to Pi.
    await session.sendCustomMessage({
      customType: 'dokana',
      content: 'delegated reply',
      display: true,
    });
    await terminal.expect('delegated reply');
    const history = structuredClone(sessionManager.getEntries());
    terminal.enter('/status');
    terminal.enter('/inspect');
    terminal.enter('/review');
    terminal.enter('/retry mail-1 reviewed effects');
    terminal.enter('/abandon mail-2 reviewed effects');
    for (const text of [
      '[status]',
      '[inspect-end]',
      'No matching delivery',
      '[retry] mail-1',
      '[abandon] mail-2',
    ])
      await terminal.expect(text);
    assert.deepEqual(sessionManager.getEntries(), history);
    const requests = fixture.submit.mock.calls.map(({ arguments: [request] }) => request);
    assert.deepEqual(
      requests.map(({ text, mode }) => [text, mode]),
      [
        ['literal request', 'prompt'],
        ['keep going', 'steer'],
        ['still running after failure', 'prompt'],
      ],
    );
    assert.equal(new Set(requests.map(({ requestId }) => requestId)).size, 3);
    assert.deepEqual(requests[1] && { ...requests[1], requestId: '<id>' }, {
      sessionId: root,
      requestId: '<id>',
      mode: 'steer',
      text: 'keep going',
      expectedRunId: 'run',
      expectedGeneration: 7,
    });
    assert.deepEqual(
      fixture.interrupt.mock.calls.map((call) => call.arguments),
      [[root]],
    );
    assert.deepEqual(
      fixture.decide.mock.calls.map((call) => call.arguments),
      [
        [messageId('mail-1'), 'retry', 'reviewed effects'],
        [messageId('mail-2'), 'abandon', 'reviewed effects'],
      ],
    );
    terminal.enter('/quit');
    assert.equal(await exit, 0);
    assert.equal(fixture.close.mock.callCount(), 1);
    assert.equal(terminal.stopped, 1);
  },
);

await test('fatal startup waits for exitReady; graceful startup rejection is not swallowed by gate', async () => {
  const options = {
    workspace: '/',
    state: '/',
    agentDir: '/',
    sessionDir: '/',
    entry: role,
    profiles: [role],
  };
  const fault = new Error('fenced writer');
  const budget = Promise.withResolvers<undefined>();
  const started = Promise.withResolvers<undefined>();
  const exit = runNativeUI(options, {}, (_options, hooks) => {
    const fixture = fakeHost(hooks);
    hooks.gate();
    const closing = Promise.reject(fault);
    void closing.catch(() => undefined);
    started.resolve(undefined);
    return {
      ...fixture.host,
      ownership: 'fatal',
      ready: closing,
      closePromise: closing,
      close: () => closing,
      fatal: Promise.resolve({ error: fault, exitReady: budget.promise }),
    };
  });
  const rejected = assert.rejects(exit, /fenced writer/);
  await started.promise;
  assert.equal(await Promise.race([rejected.then(() => false), delay(10, true)]), true);
  budget.resolve(undefined);
  await rejected;
  await assert.rejects(
    runNativeUI(options, {}, (_options, hooks) => {
      const fixture = fakeHost(hooks);
      hooks.gate();
      fixture.started.reject(new Error('database is locked'));
      return fixture.host;
    }),
    /database is locked/,
  );
});
