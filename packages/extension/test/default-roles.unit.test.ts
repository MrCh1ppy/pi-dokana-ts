import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { test } from 'node:test';
import { loadRoleConfiguration } from '@dokana/extension';

await test('packaged default is Jester with the complete, restricted role catalog', () => {
  const assetsDir = new URL('../dist/agents/', import.meta.url);
  const preset = loadRoleConfiguration();
  const { root } = preset;
  const alfred = preset.getProfile('alfred');
  const direct = loadRoleConfiguration({
    rootConfig: new URL('direct-alfred.json', assetsDir),
  });
  assert.equal(root.name, 'jester');
  assert.deepEqual(direct.root, alfred);
  assert.deepEqual(root.capabilities, {
    spawnProfiles: ['alfred'],
    sendMessageTo: ['child'],
    stopChildren: true,
  });
  assert.deepEqual(alfred.capabilities, {
    spawnProfiles: ['oracle', 'explorer', 'low-worker', 'medium-worker', 'frontend-worker'],
    sendMessageTo: ['parent', 'child'],
    stopChildren: true,
  });
  assert.deepEqual(root.tools, []);
  assert.deepEqual(alfred.tools, ['ls', 'find', 'bash']);
  const models = {
    jester: ['code-mirror-gemini', 'gemini-4-neon', 'high'],
    alfred: ['openai', 'gpt-6.2-astra', 'xhigh'],
    oracle: ['openai', 'gpt-6.2-astra', 'xhigh'],
    explorer: ['deepseek', 'deepseek-flash', 'low'],
    'low-worker': ['deepseek', 'deepseek-flash', 'low'],
    'medium-worker': ['openai', 'gpt-6.2-sol', 'medium'],
    'frontend-worker': ['kimi-for-coding', 'k3.1', 'high'],
    'deep-worker': ['openai', 'gpt-6.2-astra', 'medium'],
  };
  assert.deepEqual(
    readdirSync(assetsDir).sort(),
    [
      'README.md',
      'catalog.json',
      'default-root.json',
      'direct-alfred.json',
      ...Object.keys(models).map((id) => `${id}.md`),
    ].sort(),
  );
  for (const [name, [provider, id, thinking]] of Object.entries(models)) {
    const role = preset.getProfile(name);
    assert.deepEqual(role.model, { provider, id }, name);
    assert.equal(role.thinking, thinking, name);
  }
  for (const id of [
    'oracle',
    'explorer',
    'low-worker',
    'medium-worker',
    'frontend-worker',
    'deep-worker',
  ]) {
    const role = preset.getProfile(id);
    assert.deepEqual(role.capabilities, {
      spawnProfiles: [],
      sendMessageTo: ['parent'],
      stopChildren: false,
    });
    assert.deepEqual(
      role.tools,
      id.endsWith('-worker')
        ? ['read', 'grep', 'find', 'ls', 'edit', 'write', 'bash']
        : ['read', 'grep', 'find', 'ls'],
    );
  }
});
