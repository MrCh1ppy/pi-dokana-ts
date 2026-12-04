import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

assert.ok(process.argv[2], 'Usage: node runtime/test-cli.mjs "$(command -v pi)"');
for (const test of ["host-cli-test.mjs", "task-status-cli-test.mjs"]) {
  const result = spawnSync(process.execPath, [fileURLToPath(new URL(test, import.meta.url)), resolve(process.argv[2]),
    ...(test === "host-cli-test.mjs" ? process.argv.slice(3) : [])], { stdio: "inherit", env: { PATH: process.env.PATH } });
  assert.equal(result.status, 0, `${test} failed with ${result.signal ?? result.status}`);
}
