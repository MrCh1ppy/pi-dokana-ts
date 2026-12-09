import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';
import { loadRoleConfiguration, resolveProfileModel } from '@dokana/extension';

const assetsDir = new URL('../../../agents/', import.meta.url);

await test('the shared catalog gives roles different built-in tools and communication capabilities', () => {
  const roles = loadRoleConfiguration({ assetsDir });
  const alfred = roles.getProfile('alfred');
  const explorer = roles.getProfile('explorer');

  assert.equal(roles.root.name, 'jester');
  assert.deepEqual(roles.root.tools, []);
  assert.deepEqual(roles.root.capabilities, {
    spawnProfiles: ['alfred'], sendMessageTo: ['child'], stopChildren: true,
  });
  assert.deepEqual(alfred.tools, []);
  assert.deepEqual(alfred.capabilities, {
    spawnProfiles: ['explorer'], sendMessageTo: ['parent', 'child'], stopChildren: true,
  });
  assert.deepEqual(explorer.tools, ['read', 'grep', 'find', 'ls']);
  assert.deepEqual(explorer.capabilities, {
    spawnProfiles: [], sendMessageTo: ['parent'], stopChildren: false,
  });
  assert.ok(Object.isFrozen(explorer.tools) && Object.isFrozen(explorer.capabilities));
  assert.throws(() => roles.getProfile('constructor'), /unknown profile constructor/u);
});

await test('direct Alfred selects the same profile and prompt without changing the catalog', () => {
  const normal = loadRoleConfiguration({ assetsDir });
  const direct = loadRoleConfiguration({ assetsDir, rootConfig: new URL('direct-alfred.json', assetsDir) });
  assert.deepEqual(direct.root, normal.getProfile('alfred'));
  assert.deepEqual(direct.getProfile('explorer'), normal.getProfile('explorer'));
});

const basicRole = {
  tools: [],
  capabilities: { spawnProfiles: [], sendMessageTo: [], stopChildren: false },
};
const defaultRoot = { rootProfile: 'reviewer' };

function withConfig(definition: unknown, root: unknown, verify: (directory: URL) => void, prompt = 'Review only.'): void {
  const directory = mkdtempSync(join(tmpdir(), 'role-config-'));
  try {
    writeFileSync(join(directory, 'catalog.json'), JSON.stringify({ profiles: { reviewer: definition } }));
    writeFileSync(join(directory, 'default-root.json'), JSON.stringify(root));
    writeFileSync(join(directory, 'reviewer.md'), prompt);
    verify(pathToFileURL(directory));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

await test('a new profile can inherit the foreground model or require an exact registry match', () => {
  const foreground = { key: 'foreground' };
  const explicit = { key: 'explicit' };
  const missingModel = () => undefined;
  const defaultProfile = loadRoleConfiguration({ assetsDir }).root;
  assert.equal(resolveProfileModel(defaultProfile, foreground, missingModel), foreground);
  assert.throws(() => resolveProfileModel(defaultProfile, undefined, missingModel), /no foreground model/u);

  withConfig({ ...basicRole, model: { provider: 'local', id: 'vendor/model' }, thinking: 'high' }, defaultRoot, directory => {
    const { root } = loadRoleConfiguration({ assetsDir: directory });
    assert.equal(root.name, 'reviewer');
    assert.equal(root.thinking, 'high');
    const model = resolveProfileModel(root, foreground, (provider, id) => {
      assert.equal(provider, 'local');
      assert.equal(id, 'vendor/model');
      return explicit;
    });
    assert.equal(model, explicit);
    assert.throws(() => resolveProfileModel(root, foreground, missingModel), /model not found: local\/vendor\/model/u);
  });
});

await test('invalid roles, references, settings and assets fail closed', () => {
  const invalidDefinitions: readonly (readonly [unknown, RegExp])[] = [
    [null, /expected an object/u],
    [{ ...basicRole, shell: true }, /unknown field shell/u],
    [{ ...basicRole, tools: ['shell'] }, /tools\[0\]: expected one of/u],
    [{ ...basicRole, tools: ['read', 'read'] }, /duplicate entry/u],
    [{ ...basicRole, model: { provider: 'local', id: '' } }, /model\.id: expected/u],
    [{ ...basicRole, model: { provider: 'local', id: 'demo', apiKey: 'invalid' } }, /unknown field apiKey/u],
    [{ ...basicRole, thinking: 'extra' }, /thinking: expected one of/u],
    [{ ...basicRole, capabilities: { ...basicRole.capabilities, spawnProfiles: ['absent'] } }, /unknown profile absent/u],
    [{ ...basicRole, capabilities: { ...basicRole.capabilities, sendMessageTo: ['sibling'] } }, /sendMessageTo\[0\]/u],
    [{ ...basicRole, capabilities: { ...basicRole.capabilities, stopChildren: true } }, /require at least one spawn profile/u],
  ];
  for (const [definition, error] of invalidDefinitions) {
    withConfig(definition, defaultRoot, directory => {
      assert.throws(() => loadRoleConfiguration({ assetsDir: directory }), error);
    });
  }

  for (const [selection, error] of [
    [{ rootProfile: 'absent' }, /unknown root profile absent/u],
    [{ rootProfile: '../reviewer' }, /rootProfile: expected a profile name/u],
    [{ ...defaultRoot, profiles: {} }, /unknown field profiles/u],
  ] as const) {
    withConfig(basicRole, selection, directory => {
      assert.throws(() => loadRoleConfiguration({ assetsDir: directory }), error);
    });
  }

  withConfig(basicRole, defaultRoot, directory => {
    assert.throws(() => loadRoleConfiguration({ assetsDir: directory }), /reviewer\.md: expected a non-empty prompt/u);
  }, ' ');
  withConfig(basicRole, defaultRoot, directory => {
    const rootConfig = new URL('missing.json', `${directory.href}/`);
    assert.throws(() => loadRoleConfiguration({ assetsDir: directory, rootConfig }), /missing\.json: could not read role asset/u);
    writeFileSync(rootConfig, 'export default {}');
    assert.throws(() => loadRoleConfiguration({ assetsDir: directory, rootConfig }), /missing\.json: invalid JSON/u);
  });
});
