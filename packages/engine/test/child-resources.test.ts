import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { DefaultPackageManager, DefaultResourceLoader } from '@earendil-works/pi-coding-agent';
import { messageId, piDriver, sessionId, type Instance } from './legacy/index.js';
import { childResourceLoader } from '../dist/pi/child-resources.js';
import { localModel, type Payload } from './model.js';

await test('child loader keeps literal resources and isolates runtime generations', async () => {
  const a = childResourceLoader('SYSTEM.md');
  const b = childResourceLoader('Another role');
  const initial = a.getExtensions();
  const other = b.getExtensions();
  assert.equal(a.getExtensions(), initial);
  assert.notEqual(other.runtime, initial.runtime);
  assert.deepEqual(initial.extensions, []);
  assert.deepEqual(initial.errors, []);
  assert.deepEqual(a.getSkills(), { skills: [], diagnostics: [] });
  assert.deepEqual(a.getPrompts(), { prompts: [], diagnostics: [] });
  assert.deepEqual(a.getThemes(), { themes: [], diagnostics: [] });
  assert.deepEqual(a.getAgentsFiles(), { agentsFiles: [] });
  assert.equal(a.getSystemPrompt(), 'SYSTEM.md');
  assert.equal(a.getSystemPromptSource(), undefined);
  assert.deepEqual(a.getAppendSystemPrompt(), []);
  assert.deepEqual(a.getAppendSystemPromptSources(), []);

  a.extendResources({ skillPaths: [], promptPaths: [], themePaths: [] });
  const entry = {
    path: 'resource.md',
    metadata: { source: 'test', scope: 'temporary', origin: 'top-level' },
  } as const;
  for (const key of ['skillPaths', 'promptPaths', 'themePaths'] as const) {
    assert.throws(() => {
      a.extendResources({ [key]: [entry] });
    }, /resource discovery/u);
  }
  const extraPaths = { skillPaths: [], extensionPaths: [] };
  assert.throws(() => {
    a.extendResources(extraPaths);
  }, /resource discovery/u);
  await assert.rejects(
    a.reload({ resolveProjectTrust: () => assert.fail('trust callback must not run') }),
    /discovery options/u,
  );
  const extraOptions: { resolveProjectTrust?: () => Promise<boolean>; discover: boolean } = {
    discover: true,
  };
  await assert.rejects(a.reload(extraOptions), /discovery options/u);
  assert.equal(a.getExtensions(), initial);

  initial.runtime.flagValues.set('old', true);
  initial.runtime.invalidate(); // AgentSession.reload() invalidates before invoking the loader.
  await a.reload();
  const next = a.getExtensions();
  assert.notEqual(next, initial);
  assert.notEqual(next.runtime, initial.runtime);
  assert.equal(a.getExtensions(), next);
  assert.equal(next.runtime.flagValues.size, 0);
  next.runtime.assertActive();
  assert.equal(b.getExtensions(), other);
  other.runtime.assertActive();
});

await test('concurrent Pi children skip resource discovery and keep role tool allowlists', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'child-resources-'));
  const instances: Instance[] = [];
  const reload = t.mock.method(DefaultResourceLoader.prototype, 'reload');
  const resolve = t.mock.method(DefaultPackageManager.prototype, 'resolve');
  const roles = [
    {
      id: sessionId('reader'),
      parent: sessionId('reader-parent'),
      tools: ['read', 'send_message'],
    },
    { id: sessionId('no-tools'), parent: sessionId('other-parent'), tools: [] },
  ];
  const failure = Promise.withResolvers<never>();
  const bothRequested = Promise.withResolvers<undefined>();
  const requested = new Set<string>();
  const model = await localModel(
    dir,
    async (payload: { messages: Payload['messages']; tools?: Payload['tools'] }) => {
      const prompt = payload.messages[0]?.content;
      assert.ok(typeof prompt === 'string');
      const role = roles.find(({ id }) => prompt.includes(`\nprofile:${id}`));
      assert.ok(role);
      assert.equal(payload.messages[0]?.role, 'system');
      assert.ok(
        prompt.startsWith(
          `Your address is ${role.id}. Your final answer goes to your parent ${role.parent}.\nprofile:${role.id}`,
        ),
      );
      assert.ok(!prompt.includes('fixture-discovery-marker'));
      assert.deepEqual((payload.tools ?? []).map((tool) => tool.function.name).sort(), role.tools);
      assert.ok(!requested.has(role.id));
      requested.add(role.id);
      if (requested.size === roles.length) bothRequested.resolve(undefined);
      await bothRequested.promise;
      return `answer:${role.id}`;
    },
    failure.reject,
  );
  t.after(async () => {
    model.close();
    await Promise.all(instances.map((instance) => instance.close()));
    await rm(dir, { recursive: true, force: true });
  });
  const fixtures = [
    '.git/HEAD',
    '.agents/skills/example/SKILL.md',
    '.pi/extensions/example.ts',
    '.pi/prompts/example.md',
    '.pi/themes/example.json',
    '.pi/SYSTEM.md',
    '.pi/APPEND_SYSTEM.md',
    'AGENTS.md',
  ];
  for (const path of fixtures) {
    const file = join(dir, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, 'fixture-discovery-marker');
    assert.equal(await readFile(file, 'utf8'), 'fixture-discovery-marker');
  }
  const open = piDriver({
    cwd: dir,
    agentDir: dir,
    sessionDir: join(dir, 'history'),
    ...model,
    configure(actor) {
      return {
        prompt: `profile:${actor.id}`,
        ...(actor.id === 'reader'
          ? {
              builtinTools: ['read'],
              policy: { spawnProfiles: [], sendMessageTo: ['parent'], stopChildren: false },
            }
          : {}),
      };
    },
  });

  const unexpected = () => assert.fail('Unexpected child control call');
  const controls = { spawn: unexpected, send: unexpected, stop: unexpected };
  const ignore = () => undefined;
  const requests = roles.map(async ({ id, parent }) => {
    const settled = Promise.withResolvers<string | undefined>();
    const instance = await open({ id, parent, stopped: false }, controls, {
      settled: settled.resolve,
      observed: ignore,
      idle: ignore,
      error: failure.reject,
    });
    instances.push(instance);
    await instance.submit({ id: messageId(`start:${id}`), from: parent, to: id, text: 'Start' });
    return settled.promise;
  });
  assert.deepEqual(await Promise.race([Promise.all(requests), failure.promise]), [
    'answer:reader',
    'answer:no-tools',
  ]);
  assert.equal(requested.size, 2);
  assert.deepEqual(
    { reload: reload.mock.callCount(), resolve: resolve.mock.callCount() },
    { reload: 0, resolve: 0 },
  );
});
