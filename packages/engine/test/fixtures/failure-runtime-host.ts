import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { openDokana } from '@dokana/engine';
import type {
  Dokana,
  DokanaEvent,
  DokanaInspection,
  OpenDokanaOptions,
  RoleSpec,
} from '@dokana/engine';
import { localModel } from '../model.js';
import {
  armChildFailure,
  childExitCode,
  staleGenerationText,
  staleRunText,
} from './failure-worker-preload.js';

const work = 'synthetic F1 network-wait delivery';
const entry: RoleSpec = {
  name: 'entry',
  prompt: 'F1 synthetic root',
  model: { provider: 'local', id: 'mock' },
  tools: [],
  capabilities: { spawnProfiles: ['reviewer'], sendMessageTo: [], stopChildren: false },
};
export type RuntimeFaultCase = 'model-only' | 'external-capable';

export function runtimeFaultOptions(
  dir: string,
  kind: RuntimeFaultCase,
): OpenDokanaOptions & { sessionFile: string } {
  return {
    workspace: join(dir, 'workspace'),
    agentDir: join(dir, 'agent'),
    state: join(dir, 'state'),
    sessionDir: join(dir, 'sessions'),
    sessionFile: join(dir, 'sessions', 'f1-root.jsonl'),
    entry,
    profile(name) {
      assert.equal(name, 'reviewer');
      return {
        ...entry,
        name,
        prompt: 'F1 network-waiting child',
        tools: kind === 'external-capable' ? ['bash'] : [],
        capabilities: { ...entry.capabilities, spawnProfiles: [] },
      };
    },
  };
}

async function inspectUntil(
  engine: Dokana,
  checkpoint: string,
  ready: (inspection: DokanaInspection) => boolean,
) {
  const signal = AbortSignal.timeout(6_000);
  for (;;) {
    const snapshot = await engine.inspect();
    assert.equal(snapshot.fault, undefined, 'binding must still be operational');
    if (ready(snapshot)) return snapshot;
    await delay(15, undefined, { signal }).catch((cause: unknown) => {
      throw new Error(
        `F1 checkpoint ${checkpoint} timed out; last projection: ${JSON.stringify(snapshot)}`,
        { cause },
      );
    });
  }
}

async function assertWriterHeld(options: OpenDokanaOptions & { sessionFile: string }) {
  const history = readFileSync(options.sessionFile);
  await assert.rejects(async () => {
    const contender = await openDokana(options);
    await contender.close();
  }, /locked|busy/iu);
  assert.deepEqual(readFileSync(options.sessionFile), history);
}

async function run(dir: string, kind: RuntimeFaultCase) {
  const options = runtimeFaultOptions(dir, kind);
  const waiting = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const fault = Promise.withResolvers<DokanaEvent & { type: 'fault' }>();
  void Promise.allSettled([waiting.promise, fault.promise]); // Observe early loopback errors until checkpoints await them.
  let rootCalls = 0;
  let childCalls = 0;
  const model = await localModel(
    options.agentDir,
    async (request) => {
      if (JSON.stringify(request.messages[0]).includes('F1 network-waiting child')) {
        if (kind === 'external-capable')
          assert.deepEqual(
            request.tools.map((tool) => tool.function.name),
            ['bash'],
          );
        else if (Object.hasOwn(request, 'tools'))
          assert.deepEqual(request.tools, [], 'the model-only child advertises no tools');
        childCalls++;
        waiting.resolve(undefined);
        await release.promise;
        return 'network response never sent to the old child';
      }
      if (++rootCalls === 1)
        return { name: 'spawn_agent', args: { profile: 'reviewer', message: work } };
      return `synthetic root turn ${String(rootCalls)} complete`;
    },
    (error) => {
      waiting.reject(error);
      fault.reject(error);
    },
  );
  try {
    const stats = armChildFailure();
    const engine = await openDokana(options);
    const events: DokanaEvent[] = [];
    engine.subscribe((event) => {
      events.push(event);
      if (event.type === 'fault') fault.resolve(event);
    });
    await engine.prompt(engine.root, 'Delegate once.');
    await waiting.promise;
    const before = await inspectUntil(
      engine,
      'initial root idle',
      (snapshot) => !snapshot.busy.includes(engine.root),
    );
    const child = before.sessions.find((session) => session.parent === engine.root);
    assert.ok(child);
    const input = before.messages.find((message) => message.to === child.id);
    assert.ok(input);
    assert.equal(input.text, work);
    assert.ok(input.state === 'attempted' || input.state === 'context');
    assert.equal(stats.wrongRunInjected, 1);
    assert.ok(!JSON.stringify(before.runs).includes(staleRunText));
    await assert.rejects(engine.interrupt(child.id), {
      outcome: 'unknown',
      code: 'TRANSPORT',
      message: new RegExp(`worker exited \\(${String(childExitCode)}\\)`, 'iu'),
    });
    const after =
      kind === 'model-only'
        ? await inspectUntil(engine, 'child review', (snapshot) =>
            snapshot.messages.some((row) => row.id === input.id && row.state === 'needs_review'),
          )
        : await fault.promise.then(() => engine.inspect());
    assert.deepEqual(stats, {
      wrongRunInjected: 1,
      pendingAbort: 1,
      exits: 1,
      wrongGenerationInjected: 1,
    });
    assert.equal(after.engineEpoch, before.engineEpoch);
    assert.ok(
      events.some((event) => event.type === 'session_fault' && event.sessionId === child.id),
    );
    assert.ok(
      events.some(
        (event) =>
          event.type === 'run_end' && event.sessionId === child.id && event.outcome === 'failed',
      ),
    );
    const emitted = JSON.stringify(events);
    assert.ok(!emitted.includes(staleRunText) && !emitted.includes(staleGenerationText));
    assert.equal(childCalls, 1, 'no duplicate child execution in the old host');
    if (kind === 'model-only') {
      const reviewed = after.messages.find((row) => row.id === input.id);
      assert.ok(reviewed);
      assert.match(reviewed.reason ?? '', /Runtime fault; .*completion unknown/u);
      assert.deepEqual(
        after.messages.map((row) => row.id),
        [input.id],
      );
      await assert.rejects(
        engine.prompt(child.id, 'must await operator review'),
        /requires operator review/u,
      );
      const callsBefore = rootCalls;
      await engine.prompt(engine.root, 'Independent root turn after child quarantine.');
      await inspectUntil(
        engine,
        'independent root settlement',
        (snapshot) =>
          snapshot.runs.some(
            (view) =>
              view.sessionId === engine.root &&
              view.text === `synthetic root turn ${String(callsBefore + 1)} complete` &&
              view.outcome === 'success',
          ) && !snapshot.busy.includes(engine.root),
      );
      assert.equal(rootCalls, callsBefore + 1);
      assert.ok(
        events.some(
          (event) =>
            event.type === 'run_end' &&
            event.sessionId === engine.root &&
            event.sequence > after.sequence &&
            event.outcome === 'success',
        ),
      );
      assert.equal(childCalls, 1, 'no duplicate child execution after unrelated work');
      await assertWriterHeld(options);
      await engine.close();
      // Opening within *this still-live host* proves the known-safe close released the fence.
      const reopened = await openDokana(options);
      try {
        const persisted = await reopened.inspect();
        assert.equal(persisted.messages.find((row) => row.id === input.id)?.state, 'needs_review');
        assert.equal(childCalls, 1);
      } finally {
        await reopened.close();
      }
    } else {
      const failure = await fault.promise;
      assert.match(
        failure.message,
        new RegExp(`Agent Worker already exited \\(${String(childExitCode)}\\)`, 'u'),
      );
      assert.equal(after.fault, failure.message);
      await assert.rejects(
        engine.prompt(engine.root, 'independent run after unproven retirement'),
        {
          message: failure.message,
        },
      );
      await assert.rejects(engine.close(), /Runtime retirement is not proven; writer retained/u);
      await assertWriterHeld(options);
    }
  } finally {
    model.close();
    release.resolve(undefined);
  }
}

const dir = process.argv[2];
// Only executed as a forked fixture; importing the option helper in the test does not start a host.
const kind = process.env['DOKANA_TEST_F1_HOST'];
if ((kind === 'model-only' || kind === 'external-capable') && dir) {
  try {
    await run(dir, kind);
    // In the conservative case only old-host teardown releases the retained fence.
    process.exit(0);
  } catch (error) {
    console.error(error);
    process.exit(1);
  }
}
