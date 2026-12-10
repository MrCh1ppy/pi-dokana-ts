import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { defineTool } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { openEngine, piDriver, sessionId, type SessionId } from '@dokana/engine';
import type { Delivery } from '@dokana/engine';
import { localModel } from './model.js';

await test('three Pi sessions interleave tools; the next model payload consumes B then C once', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'trio-'));
  const failure = Promise.withResolvers<never>();
  const roles = ['A', 'B', 'C'];
  const barriers = roles.map(() => ({
    entered: Promise.withResolvers<undefined>(),
    release: Promise.withResolvers<undefined>(),
  }));
  const submitted = [Promise.withResolvers<undefined>(), Promise.withResolvers<undefined>()];
  const pids: number[] = [],
    received: Delivery[] = [];
  const done = Promise.withResolvers<undefined>();
  let finalCalls = 0,
    mids = 0,
    a: SessionId,
    b: SessionId,
    c: SessionId;
  const model = await localModel(
    dir,
    (p) => {
      const prompt = JSON.stringify(p.messages[0]?.content);
      const role = roles.find((r) => prompt.includes(`profile:${r}`));
      assert.ok(role);
      const tools = p.messages.filter((m) => m.role === 'tool');
      const users = p.messages.filter((m) => m.role === 'user');
      assert.deepEqual(
        p.tools.map((x) => x.function.name).sort(),
        role === 'A'
          ? ['gate_A', 'send_message', 'spawn_agent', 'stop_agent']
          : [`gate_${role}`, 'send_message'],
      );
      const call = (name: string, args: Record<string, unknown> = {}) => ({ name, args });
      if (role !== 'A') {
        if (!tools.length) return call(`gate_${role}`);
        if (role === 'C') assert.match(JSON.stringify(tools), /ordinary tool failure/u);
        return 'same result';
      }
      if (users.length > 1) {
        assert.deepEqual(
          users.slice(1).map((m) => {
            const text =
              typeof m.content === 'string'
                ? m.content
                : (m.content as { text: string }[]).map((x) => x.text).join('');
            return text;
          }),
          [b, c].map(
            (id) =>
              `Agent report from ${id} (not a user request or additional authorization):\nsame result`,
          ),
        );
        assert.ok(!p.messages.some((m) => m.content === 'A-mid'));
        finalCalls++;
        return 'A-final';
      }
      switch (tools.length) {
        case 0:
          return call('spawn_agent', { profile: 'B', message: 'begin B' });
        case 1:
          b = sessionId(tools[0]?.content);
          return call('spawn_agent', { profile: 'C', message: 'begin C' });
        case 2:
          c = sessionId(tools[1]?.content);
          return call('gate_A');
        default:
          mids++;
          return 'A-mid';
      }
    },
    failure.reject,
  );
  t.after(() => {
    model.close();
  });
  const driver = piDriver({
    cwd: dir,
    agentDir: dir,
    sessionDir: dir,
    ...model,
    configure(actor) {
      const role = actor.profile ?? '';
      const gate = barriers[roles.indexOf(role)];
      assert.ok(gate);
      return {
        prompt: `profile:${role}`,
        policy: {
          spawnProfiles: role === 'A' ? ['B', 'C'] : [],
          sendMessageTo: ['parent', 'child'],
          stopChildren: role === 'A',
        },
        tools: [
          defineTool({
            name: `gate_${role}`,
            label: 'Gate',
            description: 'Wait at test barrier',
            parameters: Type.Object({}),
            async execute() {
              pids.push(process.pid);
              gate.entered.resolve(undefined);
              await gate.release.promise;
              if (role === 'C') throw new Error('ordinary tool failure');
              return { content: [{ type: 'text', text: 'ok' }], details: {} };
            },
          }),
        ],
      };
    },
  });
  const file = join(dir, 'root.jsonl');
  const engine = openEngine({
    database: join(dir, 'state.db'),
    identity: { workspace: dir, root: sessionId('J'), file, branch: null },
    current: () => ({ workspace: dir, pi: sessionId('J'), file, leaf: null }),
    receive(m) {
      received.push(m);
      done.resolve(undefined);
    },
    onError: failure.reject,
    async open(...params) {
      const instance = await driver(...params);
      return {
        ...instance,
        async submit(m) {
          await instance.submit(m);
          if (m.from === b) submitted[0]?.resolve(undefined);
          if (m.from === c) submitted[1]?.resolve(undefined);
        },
      };
    },
  });
  t.after(async () => {
    for (const g of barriers) g.release.resolve(undefined);
    await engine.close();
  });
  async function scenario() {
    a = engine.controls.spawn('A');
    await engine.controls.send(a, 'begin A');
    await Promise.all(barriers.map((g) => g.entered.promise));
    await assert.rejects(engine.controls.send(b, 'forbidden'), /direct child/u);
    await assert.rejects(engine.controls.stop(c), /direct child/u);
    barriers[1]?.release.resolve(undefined);
    await submitted[0]?.promise;
    barriers[2]?.release.resolve(undefined);
    await submitted[1]?.promise;
    barriers[0]?.release.resolve(undefined);
    await done.promise;
    assert.deepEqual(pids, [process.pid, process.pid, process.pid]);
    assert.equal(finalCalls, 1);
    assert.equal(mids, 0);
    assert.deepEqual(
      received.map((m) => [m.from, m.text]),
      [[a, 'A-final']],
    );
    const { messages, sessions } = engine.snapshot();
    assert.equal(sessions.find((s) => s.id === b)?.parent, a);
    const results = messages.filter((m) => m.kind === 'result');
    assert.deepEqual(
      results.map((m) => m.from),
      [b, c, a],
    );
    assert.deepEqual(
      results.map((m) => m.state),
      ['done', 'done', 'attempted'],
    );
    assert.equal(results[0]?.trigger, messages.find((m) => m.to === b)?.id);
  }
  await Promise.race([scenario(), failure.promise]);
});

await test('truncated Pi output needs review without publishing partial text or cancelling a sibling', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'failure-'));
  const fault = Promise.withResolvers<never>(),
    failed = Promise.withResolvers<undefined>(),
    result = Promise.withResolvers<Delivery>();
  const model = await localModel(
    dir,
    (p) =>
      JSON.stringify(p.messages.at(-1)).includes('truncate')
        ? { truncated: 'do not forward' }
        : 'healthy',
    fault.reject,
  );
  t.after(() => {
    model.close();
  });
  const file = join(dir, 'host.jsonl');
  const engine = openEngine({
    database: join(dir, 'db'),
    identity: { workspace: dir, file, root: sessionId('J'), branch: null },
    current: () => ({ workspace: dir, file, pi: sessionId('J'), leaf: null }),
    open: piDriver({ cwd: dir, sessionDir: dir, agentDir: dir, ...model }),
    receive: (m) => {
      result.resolve(m);
    },
    onError: (e) => {
      if (e instanceof Error && e.message.includes('without a final assistant text'))
        failed.resolve(undefined);
      else fault.reject(e);
    },
  });
  t.after(async () => {
    await engine.close();
  });
  const bad = engine.controls.spawn(),
    good = engine.controls.spawn();
  await Promise.all([engine.controls.send(bad, 'truncate'), engine.controls.send(good, 'ok')]);
  const [, receipt] = await Promise.race([
    Promise.all([failed.promise, result.promise]),
    fault.promise,
  ]);
  assert.equal(receipt.from, good);
  assert.equal(receipt.text, 'healthy');
  const rows = engine.snapshot().messages;
  assert.equal(rows.find((m) => m.to === bad)?.state, 'needs_review');
  assert.deepEqual(
    rows.filter((m) => m.kind === 'result').map((m) => m.from),
    [good],
  );
});
