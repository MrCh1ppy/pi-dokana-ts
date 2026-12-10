import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createAgentSession,
  DefaultResourceLoader,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  agentMessage,
  openEngine,
  piDriver,
  readDelivery,
  sessionId,
  type SessionId,
} from '@dokana/engine';
import { localModel } from './model.js';

await test('host pi.sendMessage during agent_settled is not completion; custom history and the next settlement are', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'host-'));
  const fault = Promise.withResolvers<never>(),
    submitted = Promise.withResolvers<undefined>();
  let rootTurns = 0;
  const model = await localModel(
    cwd,
    (p) => {
      if (JSON.stringify(p.messages[0]).includes('Your address is')) return 'child answer';
      rootTurns++;
      if (rootTurns === 2) assert.match(JSON.stringify(p.messages.at(-1)), /child answer/u);
      return 'host answer';
    },
    fault.reject,
  );
  t.after(() => {
    model.close();
  });
  const manager = SessionManager.create(cwd, cwd),
    settingsManager = SettingsManager.inMemory({ steeringMode: 'all' });
  let api: ExtensionAPI | undefined,
    settlements = 0;
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir: cwd,
    settingsManager,
    noExtensions: true,
    noContextFiles: true,
    extensionFactories: [
      (pi) => {
        api = pi;
        pi.on('message_start', (e) => {
          if (e.message.role === 'custom' && e.message.customType === 'dokana') {
            const m = readDelivery(e.message);
            assert.ok(m);
            engine.rootObserved(m);
          }
        });
        pi.on('agent_settled', async (e) => {
          settlements++;
          if (settlements === 1) {
            await engine.controls.send(child, 'reply during settlement');
            await submitted.promise;
            assert.equal(engine.snapshot().messages.at(-1)?.state, 'attempted');
          }
          engine.rootSettled(!e.aborted);
        });
      },
    ],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd,
    agentDir: cwd,
    sessionManager: manager,
    settingsManager,
    resourceLoader: loader,
    tools: [],
    ...model,
  });
  t.after(() => {
    session.dispose();
  });
  await session.bindExtensions({
    onError: (e) => {
      fault.reject(new Error(e.error));
    },
  });
  assert.ok(api);
  const file = manager.getSessionFile();
  assert.ok(file);
  const pi = sessionId(manager.getSessionId());
  const engine = openEngine({
    database: join(cwd, 'db'),
    identity: { workspace: cwd, root: pi, file, branch: null },
    current: () => ({ file, pi, workspace: cwd, leaf: manager.getLeafId(), idle: session.isIdle }),
    open: piDriver({ cwd, agentDir: cwd, sessionDir: cwd, ...model }),
    receive(m) {
      assert.ok(api);
      api.sendMessage(agentMessage(m), { triggerTurn: true, deliverAs: 'steer' });
      submitted.resolve(undefined);
    },
    onError: fault.reject,
  });
  t.after(async () => {
    await engine.close();
  });
  const child: SessionId = engine.controls.spawn();
  await Promise.race([session.prompt('start'), fault.promise]);
  await session.waitForIdle();
  assert.equal(rootTurns, 2);
  assert.equal(settlements, 2);
  assert.deepEqual(
    engine.snapshot().messages.map((m) => m.state),
    ['done', 'done'],
  );
});
