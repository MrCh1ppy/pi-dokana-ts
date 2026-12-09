import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const cli = fileURLToPath(new URL('../../../node_modules/.bin/pi', import.meta.url));
const extension = fileURLToPath(import.meta.resolve('@dokana/extension'));

await test('real Pi 1.8.0 loads the built entry in offline RPC mode', () => {
  const version = spawnSync(process.execPath, [cli, '--version'], { encoding: 'utf8', timeout: 10_000 });
  assert.equal(version.error, undefined);
  assert.equal(version.status, 0, version.stderr);
  assert.equal(version.stdout.trim(), '1.8.0');

  const host = spawnSync(process.execPath, [cli, '--offline', '--mode', 'rpc', '--no-session', '-e', extension], {
    encoding: 'utf8',
    input: '{"type":"get_state"}\n',
    timeout: 10_000,
  });
  assert.equal(host.error, undefined);
  assert.equal(host.status, 0, host.stderr);
  assert.equal(host.stderr.replace(/^Warning: No models available\.[^\n]*\n +[^\n]+\/providers\.md\n +[^\n]+\/models\.md\n?/mu, '').trim(), '');
  assert.doesNotMatch(host.stdout, /extension_error/u);
  assert.match(host.stdout, /"command":"get_state","success":true/u);
});
