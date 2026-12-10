import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export function failureTemp() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), 'dokana-failure-')));
  const workspace = join(temp, 'workspace');
  const agentDir = join(temp, 'agent');
  const state = join(temp, 'state');
  const sessionDir = join(temp, 'sessions');
  for (const dir of [workspace, agentDir, state, sessionDir]) mkdirSync(dir);
  return {
    temp,
    workspace,
    agentDir,
    state,
    sessionDir,
    journal() {
      const files = readdirSync(state).filter((file) => file.endsWith('.sqlite'));
      const [journal] = files;
      assert.equal(files.length, 1, 'exactly one synthetic journal');
      assert.ok(journal);
      return join(state, journal);
    },
    remove() {
      rmSync(temp, { recursive: true, force: true });
    },
  };
}
