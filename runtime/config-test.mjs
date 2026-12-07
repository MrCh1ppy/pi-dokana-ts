import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig, resolveRole } from "./config.mjs";

test("role config validates each file and merges fields with their source", t => {
  const cwd = mkdtempSync(join(tmpdir(), "dokana-config-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const global = join(cwd, "global.toml"), project = join(cwd, ".pi-dokana.toml");
  process.env.PI_DOKANA_CONFIG = global;
  const model = { provider: "p", id: "org/model" };
  const ctx = { model: {}, modelRegistry: { find: (p, id) => p === model.provider && id === model.id ? model : undefined } };
  const resolve = () => resolveRole(loadConfig(cwd), "alfred", ctx);
  assert.deepEqual(resolve(), { model: ctx.model, thinkingLevel: "off" });
  writeFileSync(global, "");
  assert.deepEqual(resolve(), { model: ctx.model, thinkingLevel: "off" });
  writeFileSync(global, '[agents.alfred]\nmodel="p/org/model"\nthinking="minimal"');
  writeFileSync(project, '[agents.alfred]\nthinking="high"');
  assert.deepEqual(resolve(), { model, thinkingLevel: "high" });
  writeFileSync(global, '[agents.alfred]\nmodel="p/missing"');
  assert.throws(resolve, e => e.message.includes(global) && /agents\.alfred.*not found/.test(e.message));
  for (const [text, error] of [
    ["[agents.alfred", /agents.alfred.*Invalid TOML/], ["other=1", /top-level key other/],
    ["[agents.typo]", /agents.typo: unknown role/], ["agents=1", /agents must be a table/],
    ["agents.alfred=[]", /agents.alfred: expected a table/], ["agents.alfred.foo=1", /agents.alfred.foo/],
    ['agents.alfred.thinking="Medium"', /agents.alfred.thinking/],
    ...['"p/"', '"/id"', '"p"', '123'].map(value => [`agents.alfred.model=${value}`, /agents.alfred.model/]),
  ]) {
    writeFileSync(project, text);
    assert.throws(resolve, e => e.message.includes(project) && error.test(e.message));
  }
});
