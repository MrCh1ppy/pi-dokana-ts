# Installed CLI integration and comparison plan

## Repeatable integration

Use the repository's pinned Node and Python 3.9+. From a built checkout, run
`python3 scripts/tui.py`; `npm run test:pty` also runs typecheck/build first.
Set `DOKANA_TEST_DIRECT_ALFRED=1` to run the direct Alfred variant in a separate
invocation. Run serially after other build/test activity in the same checkout.

The harness packs the production engine and extension, installs the tarballs
in a fresh temporary app, and invokes its `node_modules/.bin/pi-dokana` with a
real PTY and explicit `--session` path. No probe, source import or workspace
symlink is needed by the installed CLI. The app, npm cache, HOME, trusted
role/model config, working directory, state and JSONL are temporary. Model
traffic goes to an ephemeral `127.0.0.1` SSE server, uses fake credentials and
performs no remote requests. npm install may fetch dependencies from the
registry. To run npm offline, point `DOKANA_NPM_CACHE` at a prepared npm cache
with all production dependencies; the harness copies its `_cacache` to the
temporary directory rather than modifying the seed.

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
  from a faster implementation. Record PTY command-keystroke response and
  newer `select`/`inspect` separately because the baseline does not have
  equivalent operations. Report cold and warm starts separately.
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
