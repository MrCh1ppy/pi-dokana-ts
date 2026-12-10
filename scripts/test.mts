import { execFileSync } from 'node:child_process';
import { globSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const sandbox = mkdtempSync(join(tmpdir(), 'dokana-test-'));
try {
  const home = join(sandbox, 'home');
  const config = join(sandbox, 'config');
  const state = join(sandbox, 'state');
  const temp = join(sandbox, 'tmp');
  for (const path of [home, config, state, temp]) mkdirSync(path, { mode: 0o700 });

  const tests = globSync('packages/*/test/**/*.test.ts', { cwd: root })
    .sort()
    .map((path) =>
      join(root, path.replace(/^(packages\/[^/]+)\/test\/(.+)\.ts$/u, '$1/.test-dist/$2.js')),
    );
  if (tests.length === 0) throw new Error('No workspace tests found');
  for (const [group, files] of Object.entries({
    unit: tests.filter((f) => f.endsWith('.unit.test.js')),
    integration: tests.filter((f) => !f.endsWith('.unit.test.js')),
  })) {
    console.log(`\nNode test runner: ${group}`);
    execFileSync(process.execPath, ['--test', '--test-timeout=30000', ...files], {
      cwd: sandbox,
      stdio: 'inherit',
      env: {
        PATH: dirname(process.execPath),
        HOME: home,
        XDG_CONFIG_HOME: config,
        XDG_CACHE_HOME: join(sandbox, 'cache'),
        XDG_DATA_HOME: join(sandbox, 'data'),
        TMPDIR: temp,
        PI_CODING_AGENT_DIR: join(config, 'pi'),
        PI_DOKANA_CONFIG: '',
        PI_DOKANA_STATE_DIR: state,
        PI_OFFLINE: '1',
      },
    });
  }
} finally {
  rmSync(sandbox, { recursive: true, force: true });
}
