import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { memoryUsage } from 'node:process';

/** Keep names low-cardinality: operation names, not agent or request IDs. */
export type TimingSink = (name: string, durationMs: number) => void;

/** Observers must not change the outcome of an operation. */
export function recordTiming(sink: TimingSink | undefined, name: string, durationMs: number): void {
  if (!sink || !Number.isFinite(durationMs) || durationMs < 0) return;
  try {
    sink(name, durationMs);
  } catch {
    // A diagnostic callback must not fail an RPC or mask its original error.
  }
}

export function startTiming(sink: TimingSink | undefined, name: string): () => void {
  if (!sink) return noop;
  const start = performance.now();
  let finished = false;
  return () => {
    if (finished) return;
    finished = true;
    recordTiming(sink, name, performance.now() - start);
  };
}

const noop = (): void => undefined;

interface OperationTiming {
  count: number;
  totalMs: number;
  maxMs: number;
}

export interface DiagnosticsWindow {
  durationMs: number;
  eventLoopDelay: { p50Ms: number; p95Ms: number; p99Ms: number; maxMs: number } | null;
  /** Active and idle are in milliseconds; utilization is a fraction of the window. */
  elu: ReturnType<typeof performance.eventLoopUtilization>;
  /** RSS is process-wide; heap, external and arrayBuffers describe the calling thread. */
  memory: ReturnType<typeof memoryUsage>;
  timings: Readonly<Record<string, Readonly<OperationTiming>>>;
}

/** Opt in by calling on the main thread; no monitoring is installed on import. */
export function startMainDiagnostics({
  report,
  intervalMs = 5_000,
  resolutionMs = 20,
}: {
  report: (window: DiagnosticsWindow) => void;
  intervalMs?: number;
  resolutionMs?: number;
}): { timing: TimingSink; stop: () => void } {
  if (!Number.isInteger(resolutionMs) || resolutionMs < 1 || resolutionMs > 2_147_483_647)
    throw new RangeError('Invalid diagnostics resolution');
  if (!Number.isInteger(intervalMs) || intervalMs <= resolutionMs || intervalMs > 2_147_483_647)
    throw new RangeError('Diagnostics interval must exceed its resolution');

  const delay = monitorEventLoopDelay({ resolution: resolutionMs });
  let startedAt = performance.now();
  let currentElu = performance.eventLoopUtilization();
  let timings = new Map<string, OperationTiming>();
  let stopped = false;
  delay.enable();
  const timer = setInterval(() => {
    const now = performance.now();
    const nextElu = performance.eventLoopUtilization();
    const window: DiagnosticsWindow = {
      durationMs: now - startedAt,
      eventLoopDelay: delay.count
        ? {
            p50Ms: delay.percentile(50) / 1e6,
            p95Ms: delay.percentile(95) / 1e6,
            p99Ms: delay.percentile(99) / 1e6,
            maxMs: delay.max / 1e6,
          }
        : null,
      elu: performance.eventLoopUtilization(nextElu, currentElu),
      memory: memoryUsage(),
      timings: Object.fromEntries(timings),
    };
    delay.reset();
    timings = new Map();
    startedAt = now;
    currentElu = nextElu;
    try {
      report(window);
    } catch {
      // Diagnostics must not crash the host.
    }
  }, intervalMs).unref();

  return {
    timing(name, durationMs) {
      if (stopped || !Number.isFinite(durationMs) || durationMs < 0) return;
      const timing = timings.get(name);
      if (timing) {
        timing.count++;
        timing.totalMs += durationMs;
        timing.maxMs = Math.max(timing.maxMs, durationMs);
      } else {
        timings.set(name, { count: 1, totalMs: durationMs, maxMs: durationMs });
      }
    },
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(timer);
      delay.disable();
      timings.clear();
    },
  };
}
