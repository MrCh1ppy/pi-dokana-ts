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
import { agentMessage, readDelivery, sessionId, messageId } from './legacy/index.js';
import { localModel } from './model.js';

for (const mode of ['default', 'all']) {
  await test(`stock host steer consumption: ${mode}`, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), 'host-mode-'));
    const entered = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const fail = Promise.withResolvers<never>();
    const counts: number[] = [];
    const model = await localModel(
      cwd,
      async (payload) => {
        counts.push(
          payload.messages.filter((m) => JSON.stringify(m.content).includes('identical mail'))
            .length,
        );
        entered.resolve(undefined);
        await release.promise;
        return 'done';
      },
      fail.reject,
    );
    t.after(() => {
      model.close();
    });
    let api: ExtensionAPI | undefined;
    const settingsManager = SettingsManager.inMemory(mode === 'all' ? { steeringMode: 'all' } : {});
    const resourceLoader = new DefaultResourceLoader({
      cwd,
      agentDir: cwd,
      settingsManager,
      noExtensions: true,
      extensionFactories: [
        (pi) => {
          api = pi;
        },
      ],
    });
    await resourceLoader.reload();
    const sessionManager = SessionManager.create(cwd, cwd);
    const { session } = await createAgentSession({
      cwd,
      agentDir: cwd,
      sessionManager,
      resourceLoader,
      settingsManager,
      tools: [],
      ...model,
    });
    t.after(() => {
      session.dispose();
    });
    await session.bindExtensions({});
    assert.ok(api);
    const run = session.prompt('human input');
    await Promise.race([entered.promise, fail.promise]);
    for (const id of ['first', 'second']) {
      api.sendMessage(
        agentMessage({
          id: messageId(id),
          from: sessionId('A'),
          to: sessionId('J'),
          text: 'identical mail',
        }),
        {
          triggerTurn: true,
          deliverAs: 'steer',
        },
      );
    }
    release.resolve(undefined);
    await Promise.race([run, fail.promise]);
    assert.deepEqual(counts, mode === 'all' ? [0, 2] : [0, 1, 2]);
    const file = sessionManager.getSessionFile();
    assert.ok(file);
    assert.deepEqual(
      SessionManager.open(file)
        .getBranch()
        .flatMap((e) => (e.type === 'custom_message' ? [readDelivery(e)?.id] : [])),
      ['first', 'second'],
    );
  });
}
