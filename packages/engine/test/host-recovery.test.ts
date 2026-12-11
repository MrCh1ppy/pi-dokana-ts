import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

for (const [scenario, title] of [
  ['exit-zero', 'unexpected Manager exit (0) is fatal and retains the writer fence'],
  ['exit-nonzero', 'unexpected Manager exit (71) is fatal and retains the writer fence'],
  ['storage-unknown', 'Storage unknown is fatal and live Storage retains the writer fence'],
  ['storage-exit-probe', 'hard Storage exit is fatal; its SQLite writer lock cannot survive'],
  ['prepare-ack', 'unknown prepare ACK retains the writer fence without retry'],
  ['finalize-ack', 'unknown finalize ACK is fatal without retry even after writer release'],
  ['review', 'recovered mail requires an explicit retry or abandon'],
] as const) {
  await test(`production Host recovery: ${title}`, async (t) => {
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'dokana-host-recovery-')));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const agentDir = join(workspace, 'agent');
    await mkdir(agentDir);
    const options = {
      workspace,
      agentDir,
      state: join(workspace, 'state'),
      sessionDir: join(workspace, 'sessions'),
      sessionFile: join(workspace, 'root.jsonl'),
      entry: {
        name: 'root',
        prompt: 'Offline recovery fixture',
        tools: [],
        capabilities: { spawnProfiles: [], sendMessageTo: [], stopChildren: false },
      },
      profiles: [],
    };
    const child = fileURLToPath(new URL('./fixtures/host-fatal.js', import.meta.url));
    const run = promisify(execFile)(process.execPath, [child, scenario, JSON.stringify(options)], {
      timeout: 12_000,
      env: {
        PATH: process.env['PATH'],
        HOME: workspace,
        XDG_CONFIG_HOME: join(workspace, 'config'),
        XDG_CACHE_HOME: join(workspace, 'cache'),
        XDG_DATA_HOME: join(workspace, 'data'),
        PI_CODING_AGENT_DIR: agentDir,
        PI_OFFLINE: '1',
      },
    });
    if (scenario === 'review') await run;
    else if (scenario === 'finalize-ack' || scenario === 'storage-exit-probe') {
      await assert.rejects(run, { code: 17, stdout: /writer acquired/u });
    } else await assert.rejects(run, { code: 17 });
  });
}
