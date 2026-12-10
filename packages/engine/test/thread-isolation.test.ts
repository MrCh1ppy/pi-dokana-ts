import { execFile } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

await test('main/Storage/Runtime isolation with synchronous gates on real Workers', async (t) => {
  // No production RPC, and no mutation of node:worker_threads in the shared test runner.
  const preload = new URL('./fixtures/worker-gate-preload.js', import.meta.url);
  const scenario = new URL('./thread-isolation-child.js', import.meta.url);
  const env = { ...process.env };
  delete env['NODE_TEST_CONTEXT']; // Do not inherit the parent runner's binary result protocol.
  try {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      ['--import', preload.href, fileURLToPath(scenario)],
      { timeout: 25_000, env },
    );
    t.diagnostic(stdout.trim());
  } catch (error) {
    if (error && typeof error === 'object' && 'stdout' in error) t.diagnostic(String(error.stdout));
    if (error && typeof error === 'object' && 'stderr' in error) t.diagnostic(String(error.stderr));
    throw error;
  }
});
