# Installed CLI integration and comparison plan

## Repeatable integration

Use the repository's pinned Node and Python 3.9+. Run `npm ci --ignore-scripts`,
`npm run hosted-pi:apply`, then `npm run check` / `npm run build`. The patch is
explicit, not an npm lifecycle hook. From the built checkout, run
`python3 scripts/tui.py --install-only` to check the distribution independently
of the native CLI. `npm run test:pty` builds and runs the native PTY scenarios.
Set `DOKANA_TEST_DIRECT_ALFRED=1` to run the direct Alfred variant in a separate
invocation. Run serially after other build/test activity in the same checkout.

The harness packs the production engine, extension and hosted Pi, then installs
the three tarballs with `--ignore-scripts` in a fresh temporary app. Before running
the installed `node_modules/.bin/pi-dokana` in a real PTY, it checks that both
Dokana packages resolve the same installed Pi with hosted API v1. A separate
install with official stock Pi must reject startup without terminal takeover.
No source import or workspace symlink is needed by the installed CLI. The apps,
npm cache, HOME, trusted
role/model config, working directory, state and JSONL are temporary. Model
traffic goes to an ephemeral `127.0.0.1` SSE server, uses fake credentials and
performs no remote requests. npm install may fetch dependencies from the
registry. To run npm offline, point `DOKANA_NPM_CACHE` at a prepared npm cache
with all production dependencies; the harness copies its `_cacache` to the
temporary directory rather than modifying the seed. Also set
`DOKANA_PI_UPSTREAM` to the original official tarball to avoid its download;
the pack tool still checks the pinned integrity.

## Baseline vs standalone measurement (plan; not a performance claim)

- Use separate built worktrees. The old baseline is `3cc1298` and uses its
  original `scripts/tui.py` with stock Pi and the probe. The candidate uses
  installed `pi-dokana` with no probe. Pin Node, npm, OS/CPU, dependency
  versions and fixture; use the same PTY size, local model and role path
  (Jester → Alfred → Explorer by default). Run direct Alfred as a separate
  series. Use one isolated install per revision for the timed series, but
  fresh session/state/workspace for each trial. Exclude npm pack/install,
  startup of the fixture server and the contender process from the core
  workload timings.
- Measure the common path, not total harness wall time: spawn → ready,
  submit input → displayed final answer, submit input → committed/idle,
  then same-file reopen → input-ready → resumed final answer. Record model
  request counts by role, number of `read` calls, and number of committed
  deliveries. Counts distinguish less orchestration or accidental repeats
  from a faster implementation. Report cold and warm starts separately.
- Sample memory externally, starting at CLI launch and ending at exit. On
  Linux use a dedicated cgroup per trial (peak/current bytes and CPU usage)
  if available; otherwise sample CLI process-tree PSS from
  `/proc/<pid>/smaps_rollup` on a fixed interval, with process-tree RSS as a
  labeled fallback. Include descendants; worker threads already share their
  process's RSS/PSS and must not be counted again. Record idle at ready,
  peak through delegation, settled idle, and reopen peak. Keep driver, npm and
  fixture server outside the CLI measurements. Use structured diagnostic
  counters only in a separate, explicitly instrumented series: loop delay,
  ELU, per-operation latency/count, and per-thread heap/external bytes where
  available (never sum thread-reported RSS).
- Collect individual samples and metadata, alternate baseline/candidate in
  serial on the same machine, and report trial count, median and tail
  percentiles (with enough trials), plus failed runs and measurement gaps.
  For scaling, add a fixed fan-out and a long history in a separate series
  using identical model inputs/outputs for both packages. Do not compare
  different concurrency, roles or provider traffic as equivalent workloads.
