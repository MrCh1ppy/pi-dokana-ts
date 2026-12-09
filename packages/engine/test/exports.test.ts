import assert from 'node:assert/strict';
import { test } from 'node:test';

await test('engine resolves to its built public entry', async () => {
  assert.match(import.meta.resolve('@dokana/engine'), /\/packages\/engine\/dist\/index\.js$/u);
  await import('@dokana/engine');
});
