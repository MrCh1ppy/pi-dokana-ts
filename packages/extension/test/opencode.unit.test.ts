import assert from 'node:assert/strict';
import { test } from 'node:test';
import { loadRoleConfiguration } from '@dokana/extension';

await test('packaged OpenCode preset preserves both entry points and specialist boundaries', () => {
  const assetsDir = new URL('../dist/agents/opencode/', import.meta.url);
  const preset = loadRoleConfiguration({ assetsDir });
  const root = preset.root;
  const direct = loadRoleConfiguration({
    assetsDir,
    rootConfig: new URL('direct-alfred.json', assetsDir),
  });
  assert.equal(root.name, 'jester');
  assert.deepEqual(root.capabilities.spawnProfiles, ['alfred']);
  assert.deepEqual(direct.root, preset.getProfile('alfred'));
  assert.deepEqual(direct.root.capabilities.spawnProfiles, [
    'oracle',
    'explorer',
    'low-worker',
    'medium-worker',
    'frontend-worker',
  ]);
  for (const role of [root, direct.root]) assert.deepEqual(role.tools, []);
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
    assert.ok(role.model && role.thinking);
  }
  assert.equal(loadRoleConfiguration().root.model, undefined);
});
