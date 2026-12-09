import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createEngine } from '@dokana/engine';
import type { OpenInstance } from '@dokana/engine';

await test('settled can deliver immediately; retired and stopped instances lose all authority', async () => {
  const opens: Parameters<OpenInstance>[] = [];
  const closed = new Set<number>();
  const inputs: string[] = [], replies: string[] = [];
  const root = createEngine('J', async (from, text) => {
    replies.push(text);
    if (text === 'again') await root.send(from, 'next');
  }, (...args) => {
    const n = opens.push(args);
    return Promise.resolve({ history: 'history', idle: () => true,
      submit(message) { inputs.push(message.text); return Promise.resolve(); },
      close() { closed.add(n); return Promise.resolve(); },
    });
  }, (_id, err) => { throw err; });
  const a = root.spawn();
  await root.send(a, 'first');
  const first = opens[0];
  assert.ok(first);
  first[2].settled('again');
  first[2].idle();
  await new Promise(resolve => { setImmediate(resolve); });
  assert.deepEqual(inputs, ['first', 'next']);
  assert.ok(closed.has(1));
  const next = opens[1];
  assert.ok(next);
  assert.equal(next[0].id, a);
  assert.equal(next[0].history, 'history');
  first[2].idle(); first[2].settled('stale');
  assert.throws(() => first[1].spawn(), /Expired/u);
  await assert.rejects(first[1].send('J', 'stale'), /Expired/u);
  await next[1].send('J', 'progress');
  await root.stop(a);
  assert.ok(closed.has(2));
  next[2].settled('late');
  await assert.rejects(next[1].stop(a), /Expired/u);
  assert.deepEqual(replies, ['again', 'progress']);
});
