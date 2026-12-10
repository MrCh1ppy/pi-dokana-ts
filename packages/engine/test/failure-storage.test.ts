import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { messageId, openDokana } from '@dokana/engine';
import type { Dokana, DokanaEvent, OpenDokanaOptions, RoleSpec } from '@dokana/engine';
import { runtimeFaultOptions } from './fixtures/failure-runtime-host.js';
import { failureTemp } from './fixtures/failure-temp.js';
import {
  clearSpawnAckInjection,
  injectionExitCode,
  loseSpawnAck,
  probe,
} from './fixtures/failure-worker-preload.js';
import { localModel } from './model.js';

const work = 'synthetic delegated work with ambiguous commit';

for (const mode of ['exit', 'stay'] as const) {
  await test(
    mode === 'exit'
      ? 'F2: committed spawn loses ACK and Storage dies; old engine freezes and fresh engine finds one commit'
      : 'F3: an ambiguous spawn freezes the old engine without releasing its live Storage writer fence',
    { timeout: 20_000 },
    async (t) => {
      const f = failureTemp();
      const engineFault = Promise.withResolvers<DokanaEvent & { type: 'fault' }>();
      const engines: { first?: Dokana; resumed?: Dokana } = {};
      let requests = 0;
      let recovering = false;
      const model = await localModel(
        f.agentDir,
        () => {
          requests++;
          return recovering
            ? 'synthetic completed work'
            : {
                name: 'spawn_agent',
                args: { profile: 'reviewer', message: work },
              };
        },
        engineFault.reject,
      );
      // Attach before prompting, including the local-model failure path.
      void engineFault.promise.catch(() => {
        // Observed again by the test at the fault checkpoint.
      });
      t.after(async () => {
        clearSpawnAckInjection();
        try {
          await Promise.allSettled([engines.first?.close(), engines.resumed?.close()]);
        } finally {
          model.close();
          f.remove();
        }
      });
      const entry: RoleSpec = {
        name: 'entry',
        prompt: 'Synthetic fault test entry',
        model: { provider: 'local', id: 'mock' },
        tools: [],
        capabilities: { spawnProfiles: ['reviewer'], sendMessageTo: [], stopChildren: false },
      };
      const options: OpenDokanaOptions = {
        workspace: f.workspace,
        state: f.state,
        sessionDir: f.sessionDir,
        agentDir: f.agentDir,
        entry,
        profile(name) {
          assert.equal(name, 'reviewer');
          return { ...entry, name, capabilities: { ...entry.capabilities, spawnProfiles: [] } };
        },
      };
      const injected = loseSpawnAck(mode);
      const engine = await openDokana(options);
      engines.first = engine;
      const startup = await engine.inspect();
      assert.deepEqual(
        startup.sessions.map((actor) => actor.id),
        [engine.root],
      );
      assert.deepEqual(startup.messages, []);
      assert.equal(requests, 0);
      // Fresh prepare must persist its Pi identity before any prompt/model traffic.
      const [history] = readdirSync(f.sessionDir);
      assert.ok(history);
      const file = join(f.sessionDir, history);
      const initial = readFileSync(file, 'utf8');
      const [header] = initial.split('\n');
      assert.ok(header && initial.endsWith('\n'));
      assert.partialDeepStrictEqual(JSON.parse(header) as object, {
        type: 'session',
        version: 3,
        cwd: f.workspace,
        id: engine.root,
      });
      const events: DokanaEvent[] = [];
      engine.subscribe((event) => {
        events.push(event);
        if (event.type === 'fault') engineFault.resolve(event);
      });
      await engine.prompt(engine.root, 'Delegate one synthetic item.');
      const fault = await engineFault.promise;
      assert.equal(
        Atomics.load(injected, probe.lostAck),
        1,
        'exactly one successful spawn ACK intercepted',
      );
      const faultPattern =
        mode === 'exit'
          ? new RegExp(`worker exited \\(${String(injectionExitCode)}\\)`, 'iu')
          : /synthetic lost spawn acknowledgement/iu;
      assert.match(fault.message, faultPattern);
      const frozen = await engine.inspect();
      assert.equal(frozen.engineEpoch, startup.engineEpoch);
      assert.equal(frozen.fault, fault.message);
      await assert.rejects(engine.prompt(engine.root, 'must not execute'), {
        message: fault.message,
      });
      await assert.rejects(engine.interrupt(engine.root), { message: fault.message });
      await assert.rejects(engine.decide(messageId('synthetic'), 'retry', 'must not mutate'), {
        message: fault.message,
      });
      assert.throws(() => engine.subscribe(() => assert.fail('faulted subscription ran')), {
        message: fault.message,
      });
      assert.equal((await engine.inspect()).sequence, fault.sequence);
      assert.equal(events.filter((event) => event.type === 'fault').length, 1);
      assert.equal(
        Atomics.load(injected, probe.storageStarted),
        1,
        'the faulted epoch did not replace Storage',
      );
      const exit = Atomics.waitAsync(injected, probe.runtimeExited, 0, 8_000);
      if (exit.async) await exit.value;
      assert.equal(Atomics.load(injected, probe.runtimeExited), 1, 'the old Runtime thread exited');
      if (mode === 'stay') {
        // The writer key excludes branch identity: a contender may not prepare a different
        // branch of this same physical file while the faulted engine still owns the fence.
        const atFault = readFileSync(file);
        await assert.rejects(async () => {
          const contender = await openDokana({
            ...options,
            sessionFile: file,
            branchLeaf: 'outside-branch',
          });
          await contender.close();
        }, /(?:database is )?(?:locked|busy)/iu);
        assert.deepEqual(readFileSync(file), atFault, 'failed contender did not write the history');
        await engine.close();
      } else {
        // A dead Storage worker cannot acknowledge close. The old epoch must still retire
        // Runtime(s); allow either proven already-exited cleanup or an explicit RPC-closed error.
        await engine.close().catch((error: unknown) => {
          assert.match(String(error), /(?:RPC peer is closed|worker exited)/iu);
        });
      }
      clearSpawnAckInjection();
      assert.equal(requests, 1, 'no follow-up turn or mutation from the frozen epoch');
      {
        using db = new DatabaseSync(f.journal(), { readOnly: true });
        const actors = db.prepare('SELECT id FROM sessions WHERE parent=?').all(engine.root);
        assert.equal(actors.length, 1);
        const child = actors[0]?.['id'];
        assert.equal(typeof child, 'string');
        const rows = db.prepare('SELECT "to",text,state FROM messages').all();
        assert.deepEqual(
          rows.map((row) => [row['to'], row['text'], row['state']]),
          [[child, work, 'pending']],
        );
      }
      recovering = true;
      const resumed = await openDokana({ ...options, sessionFile: file });
      engines.resumed = resumed;
      const recovered = await resumed.inspect();
      assert.notEqual(recovered.engineEpoch, frozen.engineEpoch);
      assert.equal(resumed.root, engine.root);
      assert.equal(recovered.fault, undefined);
      const children = recovered.sessions.filter((actor) => actor.parent === engine.root);
      assert.equal(children.length, 1);
      assert.equal(
        recovered.messages.filter(
          (message) =>
            message.kind === 'send' && message.to === children[0]?.id && message.text === work,
        ).length,
        1,
      );
      await resumed.close();
    },
  );
}

for (const kind of ['model-only', 'external-capable'] as const) {
  await test(
    kind === 'model-only'
      ? 'F1: spontaneous exit quarantines a model-only child, reviews mail, and leaves root available'
      : 'F1: spontaneous exit with builtin capability escalates and retains fence until old-host exit',
    { timeout: 20_000 },
    async (t) => {
      const f = failureTemp();
      const options = runtimeFaultOptions(f.temp, kind);
      const host = fork(new URL('./fixtures/failure-runtime-host.js', import.meta.url), [f.temp], {
        execArgv: [],
        env: { ...process.env, DOKANA_TEST_F1_HOST: kind },
      });
      const exit = once(host, 'exit');
      t.after(async () => {
        try {
          host.kill();
          await exit;
        } finally {
          f.remove();
        }
      });
      assert.deepEqual(await exit, [0, null], `old host completed ${kind} assertions`);
      let messageIdBefore: unknown;
      {
        using db = new DatabaseSync(f.journal(), { readOnly: true });
        const [mail, ...rest] = db.prepare('SELECT id, state FROM messages').all();
        assert.ok(mail);
        assert.deepEqual(rest, []);
        if (kind === 'model-only') {
          assert.equal(mail['state'], 'needs_review');
          return;
        }
        assert.ok(mail['state'] === 'attempted' || mail['state'] === 'context');
        messageIdBefore = mail['id'];
      }
      let replayed = 0;
      const model = await localModel(
        f.agentDir,
        () => {
          replayed++;
          return 'unexpected automatic replay';
        },
        (error) => {
          throw error;
        },
      );
      try {
        const reopened = await openDokana(options);
        try {
          const recovered = await reopened.inspect();
          assert.equal(recovered.fault, undefined);
          assert.equal(recovered.messages.length, 1);
          assert.equal(recovered.messages[0]?.id, messageIdBefore);
          assert.equal(recovered.messages[0]?.state, 'needs_review');
          assert.match(recovered.messages[0].reason ?? '', /Interrupted; .*completion unknown/u);
        } finally {
          await reopened.close();
        }
        assert.equal(replayed, 0);
      } finally {
        model.close();
      }
    },
  );
}
