import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { DokanaEvent } from '@dokana/engine';
import { startDokanaHost, type DokanaHostOptions, type RuntimeBinding } from '@dokana/engine/host';

async function fixture(t: TestContext): Promise<DokanaHostOptions> {
  const workspace = await realpath(await mkdtemp(join(tmpdir(), 'dokana-host-')));
  t.after(() => rm(workspace, { force: true, recursive: true }));
  const agentDir = join(workspace, 'agent');
  await mkdir(agentDir);
  return {
    workspace,
    agentDir,
    state: join(workspace, 'state'),
    sessionDir: join(workspace, 'sessions'),
    sessionFile: join(workspace, 'root.jsonl'),
    entry: {
      name: 'root',
      prompt: 'Test without a model',
      tools: [],
      capabilities: { spawnProfiles: [], sendMessageTo: [], stopChildren: false },
    },
    profiles: [],
  };
}

const noop = () => undefined;
const inert = { bind: noop, gate: noop, cleanup: noop };

await test('production Host binds before ready, receives no-model run results, and releases after disposal', async (t) => {
  const options = await fixture(t);
  const bound = Promise.withResolvers<RuntimeBinding>();
  const mounted = Promise.withResolvers<undefined>();
  const enteredCleanup = Promise.withResolvers<undefined>();
  const finishCleanup = Promise.withResolvers<undefined>();
  const runEnded = Promise.withResolvers<DokanaEvent>();
  const lifecycle: string[] = [];
  const host = startDokanaHost(options, {
    bind(binding) {
      lifecycle.push('bind');
      bound.resolve(binding);
      return mounted.promise;
    },
    gate() {
      lifecycle.push('gate');
    },
    async cleanup() {
      lifecycle.push('cleanup');
      enteredCleanup.resolve(undefined);
      await finishCleanup.promise;
    },
    onEvent(event) {
      if (event.type === 'run_end') runEnded.resolve(event);
    },
  });
  t.after(async () => {
    mounted.resolve(undefined);
    finishCleanup.resolve(undefined);
    await host.close();
  });
  const binding = await bound.promise;
  assert.equal(host.ownership, 'starting');
  assert.equal(binding.epoch, host.engineEpoch);
  assert.equal(binding.runtime.session.sessionManager.getSessionId(), binding.id);
  await assert.rejects(host.client.inspect(), { code: 'CLOSED' });
  mounted.resolve(undefined);
  const { root } = await host.ready;
  assert.equal(root, binding.id);
  const receipt = await host.client.submit({
    mode: 'prompt',
    requestId: 'no-model',
    sessionId: root,
    text: 'test prompt',
  });
  const ended = await runEnded.promise;
  assert.equal(ended.type, 'run_end');
  assert.equal(ended.runId, receipt.runId);
  assert.equal(ended.outcome, 'failed');
  assert.match(ended.reason ?? '', /model/iu);
  assert.equal((await host.client.inspect()).fault, undefined);

  assert.equal(host.close(), host.closePromise);
  assert.equal(host.close(), host.closePromise);
  await enteredCleanup.promise;
  const contender = startDokanaHost(options, inert);
  await assert.rejects(contender.ready, /locked/u);
  await contender.closePromise;
  assert.equal(contender.ownership, 'closed');
  assert.equal(host.ownership, 'closing');
  finishCleanup.resolve(undefined);
  await host.closePromise;
  assert.deepEqual(lifecycle, ['bind', 'gate', 'cleanup']);

  const reopened = startDokanaHost(options, inert);
  t.after(() => reopened.close());
  assert.equal((await reopened.ready).root, root);
  assert.notEqual(reopened.engineEpoch, host.engineEpoch);
});

await test('close during bind aborts startup without waiting for mount', async (t) => {
  const options = await fixture(t);
  const bound = Promise.withResolvers<AbortSignal>();
  const lifecycle: string[] = [];
  const host = startDokanaHost(options, {
    bind(_binding, signal) {
      bound.resolve(signal);
      return new Promise<void>(() => undefined);
    },
    gate() {
      lifecycle.push('gate');
    },
    cleanup() {
      lifecycle.push('cleanup');
    },
  });
  const signal = await bound.promise;
  const closed = host.close();
  assert.equal(signal.aborted, true);
  await assert.rejects(host.ready, { code: 'CLOSED' });
  await closed;
  assert.deepEqual(lifecycle, ['gate', 'cleanup']);
});

await test('startup errors before bootstrap and during bind cleanly retire', async (t) => {
  const options = await fixture(t);
  const missing = startDokanaHost(
    { ...options, workspace: join(options.workspace, 'missing') },
    inert,
  );
  await assert.rejects(missing.ready, /ENOENT/u);
  await missing.closePromise;

  let cleaned = false;
  const rejected = startDokanaHost(options, {
    ...inert,
    bind() {
      throw new Error('mount failed');
    },
    cleanup() {
      cleaned = true;
    },
  });
  await assert.rejects(rejected.ready, /mount failed/u);
  await rejected.closePromise;
  assert.equal(cleaned, true);
  const reopened = startDokanaHost(options, inert);
  t.after(() => reopened.close());
  await reopened.ready;
});

for (const fault of ['manager', 'storage', 'root', 'cleanup'] as const) {
  await test(`${fault} loss is fatal and allows bounded whole-process exit`, async (t) => {
    const options = await fixture(t);
    const child = fileURLToPath(new URL('./fixtures/host-fatal.js', import.meta.url));
    await assert.rejects(
      promisify(execFile)(process.execPath, [child, fault, JSON.stringify(options)], {
        timeout: 12_000,
      }),
      { code: 17 },
    );
    const reopened = startDokanaHost(options, inert);
    t.after(() => reopened.close());
    await reopened.ready;
  });
}
