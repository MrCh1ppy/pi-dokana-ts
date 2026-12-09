import assert from 'node:assert/strict';
import { test } from 'node:test';
import dokana from '@dokana/extension';

await test('extension exports a Pi factory', () => {
  assert.equal(typeof dokana, 'function');
});
