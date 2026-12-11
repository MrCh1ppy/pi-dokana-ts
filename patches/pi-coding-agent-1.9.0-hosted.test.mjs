// node --test patches/pi-coding-agent-1.9.0-hosted.test.mjs
// Set PI_HOSTED_TEST_PACKAGE to an absolute path to a patched npm package root with dependencies installed.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';

const pkg = process.env.PI_HOSTED_TEST_PACKAGE;
assert.ok(pkg, 'Set PI_HOSTED_TEST_PACKAGE to the patched temporary package root');

class TestTerminal {
  columns = 100;
  rows = 32;
  kittyProtocolActive = false;
  writes = [];
  stops = 0;
  input;
  start(input) {
    this.input = input;
    this.enter('early startup input');
  }
  stop() {
    this.stops++;
  }
  enter(text) {
    this.input(`\x1b[200~${text}\x1b[201~`);
    this.input('\r');
  }
  write(data) {
    this.writes.push(data);
  }
  hideCursor() {}
  showCursor() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
  moveBy() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  async drainInput() {}
}

test('hosted Pi 1.9.0 terminal actions', { timeout: 10_000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-hosted-actions-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agentDir = join(root, 'agent');
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const scope = join(root, 'node_modules', '@earendil-works');
  const entry = join(root, 'probe.mjs');
  await mkdir(scope, { recursive: true });
  await symlink(pkg, join(scope, 'pi-coding-agent'), 'junction');
  await writeFile(entry, "export * from '@earendil-works/pi-coding-agent';\n");
  const pi = await import(pathToFileURL(entry).href);
  assert.equal(
    pi.HOSTED_INTERACTIVE_API_VERSION,
    1,
    'package-root capability before terminal construction',
  );
  const {
    AgentSessionRuntime,
    InteractiveMode,
    SessionManager,
    SettingsManager,
    createAgentSessionFromServices,
    createAgentSessionServices,
  } = pi;
  const settingsManager = SettingsManager.inMemory({ showImages: true });
  const services = await createAgentSessionServices({
    cwd: root,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      noExtensions: true,
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  const manager = SessionManager.inMemory(root);
  manager.appendMessage({ role: 'user', content: 'existing transcript', timestamp: Date.now() });
  const { session } = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    noTools: 'all',
  });
  const runtime = new AgentSessionRuntime(session, services, () => assert.fail('new runtime'));
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('network access'));
  function forbid(ctx, object, keys) {
    return keys.map((key) => ctx.mock.method(object, key, () => assert.fail(`unexpected ${key}`)));
  }
  const forbidden = [
    ...forbid(t, runtime, [
      'setBeforeSessionInvalidate',
      'setRebindSession',
      'dispose',
      'newSession',
      'switchSession',
      'fork',
      'importFromJsonl',
    ]),
    ...forbid(t, session, [
      'prompt',
      'steer',
      'followUp',
      'clearQueue',
      'abort',
      'abortRetry',
      'abortCompaction',
      'setModel',
      'compact',
      'reload',
      'executeBash',
      'bindExtensions',
    ]),
    ...forbid(t, services.resourceLoader, [
      'reload',
      'getThemes',
      'getSkills',
      'getExtensions',
      'getPrompts',
    ]),
    ...forbid(t, settingsManager, [
      'setHideThinkingBlock',
      'setDefaultThinkingLevel',
      'setDefaultModelAndProvider',
    ]),
    ...forbid(t, process, ['exit', 'kill']),
  ];
  // A stock Git footer would discover and display this branch. Hosted never looks for it.
  await mkdir(join(root, '.git'));
  await writeFile(join(root, '.git', 'HEAD'), 'ref: refs/heads/hosted-git-sentinel\n');
  const listenerCount = session._eventListeners.length;
  const exitListeners = process.listenerCount('exit');
  const signalListeners = ['SIGTERM', 'SIGHUP', 'SIGTSTP', 'uncaughtException'].map((e) =>
    process.listenerCount(e),
  );

  await t.test('validate options before touching the runtime; stop before init', async () => {
    const terminal = new TestTerminal();
    const host = { version: 1, onAction: () => assert.fail('unexpected action') };
    assert.throws(() => new InteractiveMode(null, { hosted: { ...host, version: 2 } }), /API v1/);
    for (const key of [
      'initialMessage',
      'initialMessages',
      'initialImages',
      'programResumeToken',
      'programResumeFlags',
      'autoTrustOnReloadCwd',
    ]) {
      assert.throws(() => new InteractiveMode(null, { hosted: host, [key]: '' }), new RegExp(key));
    }
    assert.throws(
      () => new InteractiveMode(null, { hosted: host, initialThemeSetting: 'custom' }),
      /built-in/,
    );
    assert.throws(
      () => new InteractiveMode(null, { hosted: { ...host, commands: ['quit'] } }),
      /Invalid hosted command/,
    );
    const view = new InteractiveMode(runtime, { hosted: host, terminal });
    view.stop();
    view.setHostedReady();
    await view.run();
    assert.equal(terminal.input, undefined);
    assert.equal(session._eventListeners.length, listenerCount);
  });

  for (const tuiMode of ['regular', 'fullscreen']) {
    await t.test(`${tuiMode}: subscribe, gate, dispatch, reject and stop`, async (ctx) => {
      const terminal = new TestTerminal();
      const actions = [];
      const held = Promise.withResolvers();
      const view = new InteractiveMode(runtime, {
        tuiMode,
        terminal,
        hosted: {
          version: 1,
          commands: ['status', 'inspect', 'settings'],
          async onAction(action) {
            actions.push(action);
            if (action.type === 'text') await held.promise;
            if (action.type === 'command' && action.name === 'status')
              view.showHostedFeedback('host status result');
            if (action.type === 'command' && action.name === 'inspect')
              view.showHostedFeedback(
                'host inspect result\nsecond row \x1b]52;c;SENTINEL\x07',
                'warning',
              );
            if (action.type === 'command' && action.name === 'settings')
              throw new Error('host refused settings');
          },
        },
      });
      ctx.after(() => view.stop());
      await view.init();
      assert.equal(session._eventListeners.length, listenerCount + 1);
      const runner = view.run();
      let ended = false;
      void runner.then(() => {
        ended = true;
      });
      terminal.input('\x1b');
      terminal.input('\x04');
      terminal.enter('/quit');
      await session.sendCustomMessage({
        customType: 'host',
        content: 'live pre-ready message',
        display: true,
      });
      view.renderer.renderNow();
      assert.match(terminal.writes.join(''), /existing transcript/);
      assert.match(terminal.writes.join(''), /live pre-ready message/);
      assert.doesNotMatch(terminal.writes.join(''), /early startup input|hosted-git-sentinel/);
      assert.deepEqual(actions, []);

      view.setHostedReady();
      const entries = structuredClone(manager.getEntries());
      terminal.enter('ordinary text');
      terminal.enter('/steer\tsecond\nline');
      terminal.enter('/status tab info');
      terminal.enter('/inspect');
      terminal.enter('/settings');
      await Promise.resolve();
      view.renderer.renderNow();
      assert.match(terminal.writes.join(''), /host status result/);
      assert.match(terminal.writes.join(''), /host inspect result/);
      assert.match(terminal.writes.join(''), /second row/);
      assert.doesNotMatch(terminal.writes.join(''), /SENTINEL/);
      session._emit({ type: 'compaction_start', reason: 'manual' });
      terminal.input('\x1b');
      session._emit({ type: 'compaction_end', reason: 'manual', aborted: true });
      session._emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2, delayMs: 1000 });
      terminal.input('\x1b');
      session._emit({ type: 'auto_retry_end', success: true });
      terminal.enter('/abort');
      for (const text of [
        '/new',
        '/fork',
        '/tree',
        '/clone',
        '/resume',
        '/model gpt',
        '/thinking high',
        '/import /tmp/file',
        '/trust',
        '/reload',
        '/skill:demo',
        '/compact',
        '/quit now',
        '/steer',
        '!touch file',
        '!!touch file',
        '@secret',
      ])
        terminal.enter(text);

      // Native key events, not direct calls to submit/stock-action methods.
      terminal.input('\x1b[200~draft\x1b[201~');
      terminal.input('\x04'); // Ctrl+D with a draft is not quit.
      terminal.input('\x03'); // Clear draft only.
      terminal.input('\x03'); // Empty: delegate abort, even if the host already has work in flight.
      terminal.input('\x03'); // Repeat does not trigger quit.
      terminal.input('\x1b[200~keep this draft\x1b[201~');
      for (const key of [
        '\x1a',
        '\x16',
        '\x10',
        '\x07',
        '\x1b\r',
        '\x1b[9;2u',
        '\x1b[100;6u',
        '\x1b[13;5u',
        '\x1b[120;5u',
        '\x1b[<2;1;1M',
      ])
        terminal.input(key);
      assert.equal(view.defaultEditor.getText(), 'keep this draft');
      view.renderer.renderNow();
      const feedback = terminal.writes.join('');
      assert.match(feedback, /Clipboard and image paste are not supported/);
      assert.match(feedback, /External editor is not supported/);
      assert.match(feedback, /Model shortcuts is not supported/);
      assert.match(feedback, /Debug shortcut is not supported/);
      assert.match(feedback, /Follow-up shortcut is not supported/);
      terminal.input('\x03');
      terminal.input('\x0f');
      terminal.input('\x04');
      terminal.enter('/quit');
      await Promise.resolve();
      assert.deepEqual(actions, [
        { type: 'text', text: 'ordinary text' },
        { type: 'steer', text: 'second\nline' },
        { type: 'command', name: 'status', args: 'tab info' },
        { type: 'command', name: 'inspect', args: '' },
        { type: 'command', name: 'settings', args: '' },
        { type: 'abort' },
        { type: 'abort' },
        { type: 'abort' },
        { type: 'abort' },
        { type: 'abort' },
        { type: 'quit' },
        { type: 'quit' },
      ]);
      assert.deepEqual(manager.getEntries(), entries);
      assert.equal(view.defaultEditor.history.length, 0);
      view.renderer.renderNow();
      assert.match(terminal.writes.join(''), /host refused settings/);
      assert.equal(ended, false, 'quit requests must not end the view without the host');
      view.setHostedReady(false);
      terminal.enter('/abort');
      assert.equal(actions.length, 12);
      view.stop(); // No need to wait for the unresolved host text callback.
      await runner;
      view.stop();
      assert.equal(terminal.stops, 1);
      assert.equal(session._eventListeners.length, listenerCount);
      assert.equal(process.listenerCount('exit'), exitListeners);
      assert.deepEqual(
        ['SIGTERM', 'SIGHUP', 'SIGTSTP', 'uncaughtException'].map((e) => process.listenerCount(e)),
        signalListeners,
      );
      view.setHostedReady();
      terminal.enter('/quit');
      view.showHostedFeedback('late status');
      assert.equal(actions.length, 12);
      assert.doesNotMatch(terminal.writes.join(''), /late status/);
      held.resolve();
    });
  }

  await t.test('host can end run synchronously in its quit callback', async (ctx) => {
    const terminal = new TestTerminal();
    const view = new InteractiveMode(runtime, {
      terminal,
      hosted: {
        version: 1,
        onAction(action) {
          assert.deepEqual(action, { type: 'quit' });
          view.stop();
        },
      },
    });
    ctx.after(() => view.stop());
    const runner = view.run();
    view.setHostedReady();
    terminal.enter('/quit');
    await runner;
    assert.equal(terminal.stops, 1);
    assert.equal(session._eventListeners.length, listenerCount);
  });

  assert.equal(fetch.mock.callCount(), 0);
  for (const fn of forbidden) assert.equal(fn.mock.callCount(), 0);
  t.mock.restoreAll();
  await t.test('stock construction remains opt-in only', (ctx) => {
    const setRebind = ctx.mock.method(runtime, 'setRebindSession', runtime.setRebindSession);
    const view = new InteractiveMode(runtime, { terminal: new TestTerminal() });
    ctx.after(() => view.stop());
    assert.equal(setRebind.mock.callCount(), 1);
    assert.throws(() => view.setHostedReady(), /not hosted/);
  });
});
