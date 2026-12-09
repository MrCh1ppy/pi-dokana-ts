import assert from 'node:assert/strict';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

await test('runner isolates HOME, config and SQLite state without credentials', () => {
  const cwd = process.cwd();
  assert.equal(homedir(), join(cwd, 'home'));
  assert.equal(tmpdir(), join(cwd, 'tmp'));
  assert.equal(process.env['PI_CODING_AGENT_DIR'], join(cwd, 'config', 'pi'));
  assert.equal(process.env['PI_DOKANA_CONFIG'], '');
  const state = process.env['PI_DOKANA_STATE_DIR'];
  assert.equal(state, join(cwd, 'state'));
  assert.ok(!Object.keys(process.env).some(key => /KEY|TOKEN|SECRET|AUTH/u.test(key)));

  using database = new DatabaseSync(join(state, 'smoke.sqlite'));
  database.exec('CREATE TABLE smoke (id INTEGER PRIMARY KEY)');
});
