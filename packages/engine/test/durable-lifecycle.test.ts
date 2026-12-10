import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import {
  agentMessage,
  openEngine,
  sessionId,
  type SessionId,
  type Change,
} from './legacy/index.js';
import type { Controls, OpenInstance } from './legacy/index.js';

for (const failedRelease of [false, true])
  await test(
    failedRelease
      ? 'rejected disposal fences concurrent wakes until process exit'
      : 'release window serializes wakes; stop refuses live children and grandchildren',
    async () => {
      const workspace = mkdtempSync(join(tmpdir(), 'release-')),
        file = join(workspace, 'host.jsonl');
      const identity = { workspace, file, root: sessionId('J'), branch: null };
      const releasing = Promise.withResolvers<undefined>(),
        resume = Promise.withResolvers<undefined>(),
        ready = Promise.withResolvers<undefined>();
      const inputs: string[] = [],
        slots: Parameters<OpenInstance>[] = [],
        root: string[] = [];
      let grandchild: SessionId | undefined, leaf: SessionId | undefined;
      const leafReady = Promise.withResolvers<Controls>();
      const closeError = new Error('driver could not confirm exit');
      const fenced = Promise.withResolvers<undefined>();
      const engine = openEngine({
        identity,
        database: join(workspace, 'db'),
        current: () => ({ workspace, file, pi: identity.root, leaf: null }),
        receive(m) {
          root.push(m.text);
        },
        onError: (err) => {
          if (err === closeError) fenced.resolve(undefined);
          else throw err;
        },
        open(...params) {
          if (params[0].id === grandchild) {
            const grandchildControls = params[1];
            const history = join(workspace, grandchild);
            return Promise.resolve({
              history,
              position: () => ({ workspace, file: history, pi: params[0].id, leaf: null }),
              idle: () => false,
              close: () => Promise.resolve(),
              submit: () => {
                leaf = grandchildControls.spawn();
                leafReady.resolve(grandchildControls);
                return Promise.resolve();
              },
            });
          }
          const [actor, ctl, events] = params,
            generation = slots.push(params),
            history = join(workspace, actor.id);
          if (generation === 1) writeFileSync(history, '');
          const sm = SessionManager.open(history, workspace, workspace);
          return Promise.resolve({
            history,
            position: () => ({
              workspace,
              file: history,
              pi: sessionId(sm.getSessionId()),
              leaf: sm.getLeafId(),
            }),
            idle: () => generation === 1,
            async submit(m) {
              inputs.push(m.text);
              const mail = agentMessage(m);
              sm.appendCustomMessageEntry('dokana', mail.content, true, mail.details);
              events.observed(m.id);
              if (generation === 1) {
                grandchild = ctl.spawn();
                await ctl.send(grandchild, 'start descendant');
                await leafReady.promise;
                await ctl.send(identity.root, 'explicit');
                events.settled('conclusion');
                events.idle();
              } else if (m.text === 'third') ready.resolve(undefined);
            },
            async close() {
              if (generation === 1) {
                releasing.resolve(undefined);
                await resume.promise;
                if (failedRelease) throw closeError;
              }
            },
          });
        },
      });
      try {
        const changes: Change[] = [];
        engine.subscribe((event) => {
          changes.push(event);
        });
        const a = engine.controls.spawn();
        assert.throws(() => engine.controls.spawn('broken', ' '), /Empty message/u);
        await engine.controls.send(a, 'first');
        await releasing.promise;
        await Promise.all([engine.controls.send(a, 'second'), engine.controls.send(a, 'third')]);
        assert.equal(slots.length, 1);
        assert.deepEqual(inputs, ['first']);
        const old = slots[0];
        assert.ok(old);
        old[2].settled('late');
        old[2].idle();
        assert.throws(() => old[1].spawn(), /Expired/u);
        resume.resolve(undefined);
        if (failedRelease) {
          await fenced.promise;
          assert.equal(slots.length, 1);
          assert.deepEqual(
            engine
              .snapshot()
              .messages.slice(-2)
              .map((m) => m.state),
            ['needs_review', 'needs_review'],
          );
          return;
        }
        await ready.promise;
        assert.equal(slots.length, 2);
        assert.deepEqual(inputs, ['first', 'second', 'third']);
        assert.ok(grandchild && leaf);
        const blockers = [grandchild, leaf];
        await assert.rejects(
          engine.controls.stop(a),
          (e) => e instanceof Error && blockers.every((id) => e.message.includes(id)),
        );
        assert.ok(!engine.snapshot().sessions.find((s) => s.id === grandchild)?.stopped);
        await (await leafReady.promise).stop(leaf);
        await slots[1]?.[1].stop(grandchild);
        await engine.controls.stop(a);
        slots[1]?.[2].settled('cancelled');
        assert.deepEqual(root, ['explicit', 'conclusion']);
        const snapshot = engine.snapshot();
        assert.deepEqual(
          changes
            .filter((e) => e.type === 'session' && e.state === 'created')
            .map((e) => e.sessionId),
          [a, grandchild, leaf],
        ); // No notification for the rolled-back spawn.
        assert.ok(snapshot.sessions.find((s) => s.id === grandchild)?.stopped);
        const [first, , explicit, result] = snapshot.messages;
        assert.ok(first && explicit && result);
        assert.equal(snapshot.sessions.find((s) => s.id === grandchild)?.createdDuring, first.id);
        assert.equal(first.resultId, result.id);
        assert.equal(explicit.kind, 'send');
        assert.equal(explicit.trigger, first.id);
        assert.deepEqual(
          snapshot.messages.slice(-2).map((m) => m.state),
          ['abandoned', 'abandoned'],
        );
        assert.deepEqual(
          changes
            .filter((e) => e.type === 'message' && e.messageId === first.id)
            .map((e) => e.state),
          ['pending', 'attempted', 'context', 'done'],
        );
        assert.deepEqual(
          changes.filter((e) => e.type === 'session' && e.sessionId === a).map((e) => e.state),
          ['created', 'stopped'],
        );
        await assert.rejects(engine.controls.send(a, 'after stop'), /live parent/u);
      } finally {
        resume.resolve(undefined);
        if (failedRelease) await assert.rejects(engine.close(), (err) => err === closeError);
        else await engine.close();
      }
    },
  );

await test('startup failure parks only its inbox; switch and normal shutdown never replay attempted host mail', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'startup-')),
    file = join(workspace, 'host.jsonl');
  const failure = Promise.withResolvers<undefined>(),
    delivered = Promise.withResolvers<undefined>();
  let calls = 0;
  const options: Parameters<typeof openEngine>[0] = {
    identity: { workspace, file, root: sessionId('J'), branch: null },
    database: join(workspace, 'db'),
    current: () => ({ workspace, file, pi: sessionId('J'), leaf: null }),
    receive() {
      calls++;
      delivered.resolve(undefined);
    },
    onError() {
      failure.resolve(undefined);
    },
    open(a, ctl) {
      if (a.profile === 'broken') return Promise.reject(new Error('Profile unavailable'));
      const history = join(workspace, a.id);
      return Promise.resolve({
        history,
        position: () => ({ workspace, file: history, pi: a.id, leaf: null }),
        idle: () => false,
        submit: () => ctl.send(sessionId('J'), 'still running'),
        close: () => Promise.resolve(),
      });
    },
  };
  const engine = openEngine(options);
  const broken = engine.controls.spawn('broken'),
    healthy = engine.controls.spawn();
  await engine.controls.send(broken, 'fails');
  await engine.controls.send(broken, 'parked');
  await engine.controls.send(healthy, 'works');
  await Promise.all([failure.promise, delivered.promise]);
  const before = engine.snapshot().messages;
  assert.equal(before[0]?.state, 'needs_review');
  assert.equal(before[1]?.state, 'pending');
  await engine.close();
  engine.rootSettled();
  const next = openEngine(options);
  try {
    assert.equal(calls, 1);
    const rows = next.snapshot().messages;
    assert.equal(rows.find((m) => m.to === 'J')?.state, 'needs_review');
    assert.equal(rows.find((m) => m.text === 'parked')?.state, 'pending');
  } finally {
    await next.close();
  }
});
