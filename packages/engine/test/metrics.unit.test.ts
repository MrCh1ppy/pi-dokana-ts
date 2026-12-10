import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { recordTiming, startMainDiagnostics, startTiming } from '../dist/core/metrics.js';
import type { DiagnosticsWindow } from '../dist/core/metrics.js';

await test('main diagnostics report windowed metrics and stop reporting after stop()', async (t) => {
  const reports: DiagnosticsWindow[] = [];
  const first = Promise.withResolvers<undefined>();
  const second = Promise.withResolvers<undefined>();
  const diagnostics = startMainDiagnostics({
    intervalMs: 60,
    resolutionMs: 5,
    report(window) {
      reports.push(window);
      if (reports.length === 1) {
        first.resolve(undefined);
        throw new Error('diagnostic observer failed');
      }
      second.resolve(undefined);
    },
  });
  t.after(diagnostics.stop);
  // Diagnostics alone do not keep the event loop alive.
  const keepAlive = setInterval(() => undefined, 1000);
  t.after(() => {
    clearInterval(keepAlive);
  });
  diagnostics.timing('storage.write', 4);
  recordTiming(diagnostics.timing, 'storage.write', 6);
  diagnostics.timing('storage.write', Number.NaN);
  diagnostics.timing('storage.write', -1);
  const finish = startTiming(diagnostics.timing, 'runtime.prompt');
  finish();
  finish();
  startTiming(undefined, 'off')();
  assert.doesNotThrow(() => {
    recordTiming(
      () => {
        throw new Error('observer');
      },
      'failed.observer',
      1,
    );
  });
  await first.promise;
  diagnostics.timing('storage.write', 2);
  await second.promise;
  const [one, two] = reports;
  assert.ok(one && two);
  assert.ok(one.durationMs > 0);
  assert.ok(one.elu.idle > 0);
  assert.ok(one.elu.active >= 0);
  assert.ok(one.elu.utilization >= 0 && one.elu.utilization <= 1);
  assert.ok(one.memory.rss > 0 && one.memory.heapUsed > 0);
  const delay = one.eventLoopDelay ?? two.eventLoopDelay;
  assert.ok(delay);
  assert.ok(delay.p50Ms > 0 && delay.p95Ms >= delay.p50Ms && delay.p99Ms >= delay.p95Ms);
  assert.ok(delay.maxMs >= delay.p99Ms);
  assert.deepEqual(one.timings['storage.write'], { count: 2, totalMs: 10, maxMs: 6 });
  assert.equal(one.timings['runtime.prompt']?.count, 1);
  assert.deepEqual(two.timings, { 'storage.write': { count: 1, totalMs: 2, maxMs: 2 } });
  diagnostics.stop();
  diagnostics.stop();
  diagnostics.timing('runtime.prompt', 4);
  await setTimeout(90);
  assert.equal(reports.length, 2);
});
