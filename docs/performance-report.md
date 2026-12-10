# Installed-CLI performance: baseline vs candidate (measured)

Status: **both series measured** — baseline `3cc1298` and the frozen candidate
tree, 12 measured trials each, serial on the same host. Everything below is
measured data, not a projection. No production source was edited for this work;
the only added files are `scripts/benchmark-workload.py` and this report.

## What is measured

Both series drive the **installed** CLI over a real PTY (45×160) against a
`127.0.0.1` SSE model with fake credentials and `PI_OFFLINE=1`, through the same
fixed Jester → Alfred → Explorer conversation. The three user inputs are
identical (`test forbidden profile`, the delegation request, `resume verification`),
and every trial must satisfy the same workload assertions:

- exactly `jester=7, alfred=3, explorer=2` model requests (matched in 12/12 trials
  of both series),
- `Dokana ready`, `PROFILE-DENIED`, the delegation marker, `HANDOFF-COMPLETE`,
  `RESUME-VERIFIED`,
- the delivery is committed: for the candidate this is recorded per trial
  (`completion.committed=1, displayed=1` in 12/12 trials). The baseline series
  predates that accounting, so its raw JSON has only `stages`, `metrics`,
  `model_calls` per trial and no `completion` block; the baseline's committed
  delivery is established by the repository's own PTY suite, not by this series'
  JSON. What is recorded on **both** sides, and is therefore the cross-series
  guarantee here, is the identical model-call counters plus the identical UX
  markers.

Launcher per revision (never inferred from tree contents):

| revision                | launcher                                       | extension loading                         |
| ----------------------- | ---------------------------------------------- | ----------------------------------------- |
| baseline `3cc1298`      | `node_modules/.bin/pi --session <file>`        | `settings.packages`                       |
| candidate (frozen tree) | `node_modules/.bin/pi-dokana --session <file>` | loaded by the launcher, no `packages` key |

Install: one isolated `npm pack` + `npm install` per revision into a temp app;
install time is excluded from every stage. The candidate install ran `--offline`
against a **private copy** of the prepared cache seed (npm only ever wrote inside
the run's own work dir) with npm 10.9.7 on the pinned Node 24.22.3 binary.

## Candidate identity (why base HEAD is not enough)

The candidate changes were uncommitted at the time of measurement, so `3cc1298` was
only their base and does not identify the measured build. The artifacts are pinned
by full SHA256:

| item                                                       | value                                                              |
| ---------------------------------------------------------- | ------------------------------------------------------------------ |
| base commit (a base, not the identity)                     | `3cc1298ef0364628fdac60012a901b6b12620df0772392f922e31ab81baec2db` |
| uncommitted entries in the frozen tree at measurement time | 55                                                                 |
| `dokana-engine-0.0.0.tgz` (43495 B)                        | `6bf239f8794a261bf91d810d1e39562f3625c577e8e268807906b1d5222de70b` |
| `dokana-extension-0.0.0.tgz` (21834 B)                     | `78c35f3e198721619a26f6ebdd910e64d7fd528962d3208de13dfbeb0afab338` |
| tarball-set sha256 (the identity used in this report)      | `15768bfa17a68988e8e84a386d25805e369d37621b737236dad4b95631e96ecb` |

The driver hashes the tarballs it actually packed and aborts when they differ from
the gate's reference artifacts, so the numbers below describe exactly that build.

## Method details that affect comparability

1. Per trial: fresh `HOME`, agent dir, state dir, workspace, assets catalog copy
   and `--session <file>`; nothing is shared between trials except the installed app.
2. Marker policy for the delegation stage: wait for `ALFRED-EVIDENCE` **or** the
   root's own `HANDOFF-COMPLETE`. A revision that renders only the selected stream
   may commit the child result without displaying it; the trial then records
   `completion.marker = "handoff"` and `delegate_turn_available = false`, and
   `delegate_turn` / `handoff_tail` stay `null` (excluded from the aggregate,
   `n: 0`). The always-defined `delegate_window` (submit → the root answer being
   displayed, not proof of a durable commit)
   is the comparable delegation figure. No extra keystrokes are added either way.
3. Reopen anchor: the first public startup marker. The baseline replayed the final
   answer (`handoff_complete`), the candidate does not replay transcripts and
   reports `dokana_ready`, so `trials[].comparability.reopen_to_ready` marks that
   column as not directly comparable instead of hiding the change.
4. Public binding: the candidate's `[ready] Dokana ready: <role> root=<id>
branch=<leaf|->` line is parsed on open and reopen; the reopen root must equal
   the open root (`same_root=true` in 12/12 trials) or the trial fails. The
   baseline prints a plain ready line, so its binding fields are `null`.
5. Untimed accounting: after each trial the session JSONL is read back
   (`completion.committed` / `displayed`).

## Environment

| item              | value                                                                               |
| ----------------- | ----------------------------------------------------------------------------------- |
| host              | 16 vCPU, 31 GB RAM, Linux (shared, other agents active)                             |
| load avg (1/5/15) | baseline 2.72/3.05/2.62 → 4.74/3.54/2.80; candidate 3.25/3.48/3.50 → 3.55/3.54/3.52 |
| Node              | v24.22.3 (pinned), npm 10.9.7 under that Node                                       |
| sample interval   | 20 ms, one sample file per process **and thread**                                   |
| trials            | 1 warmup (discarded) + 12 measured per series, serial                               |

## Results — latency (milliseconds, 12 trials per series)

Baseline `3cc1298`:

| stage             | n   | p50    | p95    | p99    | max    |
| ----------------- | --- | ------ | ------ | ------ | ------ |
| `launch_to_ready` | 12  | 711.0  | 746.0  | 747.2  | 747.2  |
| `deny_turn`       | 12  | 110.4  | 120.5  | 120.5  | 120.5  |
| `delegate_window` | 12  | 213.3  | 230.7  | 233.3  | 233.3  |
| `delegate_turn`   | 12  | 197.7  | 214.7  | 218.0  | 218.0  |
| `handoff_tail`    | 12  | 15.8   | 16.2   | 16.2   | 16.2   |
| `reopen_to_ready` | 12  | 709.8  | 736.7  | 738.7  | 738.7  |
| `resume_turn`     | 12  | 80.2   | 90.0   | 91.6   | 91.6   |
| `trial_total`     | 12  | 2004.9 | 2041.3 | 2072.1 | 2072.1 |

Frozen candidate:

| stage             | n   | p50    | p95    | p99    | max    |
| ----------------- | --- | ------ | ------ | ------ | ------ |
| `launch_to_ready` | 12  | 616.9  | 628.5  | 633.0  | 633.0  |
| `deny_turn`       | 12  | 107.2  | 109.1  | 109.8  | 109.8  |
| `delegate_window` | 12  | 1809.5 | 1820.3 | 1826.6 | 1826.6 |
| `delegate_turn`   | 0   | —      | —      | —      | —      |
| `handoff_tail`    | 0   | —      | —      | —      | —      |
| `reopen_to_ready` | 12  | 595.6  | 606.1  | 613.4  | 613.4  |
| `resume_turn`     | 12  | 100.6  | 105.1  | 107.2  | 107.2  |
| `trial_total`     | 12  | 3288.0 | 3305.8 | 3306.5 | 3306.5 |

Direct comparison (only stages whose marker is identical):

| stage                            | baseline p50 | candidate p50 | delta     | verdict                                                                                       |
| -------------------------------- | ------------ | ------------- | --------- | --------------------------------------------------------------------------------------------- |
| `launch_to_ready`                | 711.0        | 616.9         | −13.2%    | comparable                                                                                    |
| `deny_turn`                      | 110.4        | 107.2         | −2.9%     | comparable                                                                                    |
| `delegate_window`                | 213.3        | 1809.5        | **+748%** | comparable (same submission and same root answer)                                             |
| `resume_turn`                    | 80.2         | 100.6         | +25.4%    | comparable                                                                                    |
| `trial_total`                    | 2004.9       | 3288.0        | +64.0%    | comparable                                                                                    |
| `reopen_to_ready`                | 709.8        | 595.6         | —         | **not comparable**: different anchor (`handoff_complete` vs `dokana_ready`)                   |
| `delegate_turn` / `handoff_tail` | 197.7 / 15.8 | n/a (`n: 0`)  | —         | **not comparable**: candidate commits the delivery but the selected stream does not render it |

The delegation stage moved by ~1.6 s per delegated turn, while start-up got
~0.09 s faster and `resume_turn` ~0.02 s slower. Stage medians are **not
additive**: `delegate_window` and `trial_total` cover overlapping work (a trial
includes launch, denial, delegation, teardown, reopen and resume), and the
remaining stages differ independently. These are per-stage observations; no single
stage is attributed as the cause of the `trial_total` change, which would need
per-operation instrumentation inside the CLI that this harness does not have. Tail
spread is small in both series (`p99` equals the maximum for n=12), so the
delegation difference is a level shift rather than jitter.

## Results — memory, threads, event loop

| metric                               | baseline min/p50/max  | candidate min/p50/max | comparable?                          |
| ------------------------------------ | --------------------- | --------------------- | ------------------------------------ |
| `rss_at_ready`                       | 199 / 200 / 203 MB    | 181 / 184 / 186 MB    | yes (process-wide)                   |
| `rss_peak_total`                     | 232 / 234 / 247 MB    | 354 / 355 / 357 MB    | yes (process-wide)                   |
| `main_heap_peak`                     | 86 / 86 / 91 MB       | 8 / 8 / 9 MB          | **no** — see below                   |
| `heap_peak_isolates_sum`             | not recorded          | 8 / 8 / 8 MB          | **no** — worker isolates not sampled |
| ELU, whole trial (main thread)       | 0.830 / 0.831 / 0.838 | 0.015 / 0.017 / 0.019 | no (different execution model)       |
| ELU, delegation window (main thread) | 0.950 / 0.986 / 0.992 | 0.010 / 0.011 / 0.012 | no (same reason)                     |
| OS threads observed in the process   | 7                     | 7                     | informational                        |
| `sampled_processes`                  | 2                     | 2                     | yes (two sequential PTY runs)        |

**Execution model differs and the heap row must not be read as a regression or an
improvement.** In the baseline all roles run on the same main execution thread as
Promises (in-process async), so `main_heap_peak` covers every role and the main
thread is busy (ELU ≈ 0.83). In the candidate roles run on Worker threads; the main
isolate stays mostly idle (ELU ≈ 0.017) and role heaps live in worker isolates,
which this instrumentation does not sample. Consequently 8 MB is "main isolate
only", not "total heap", and the ELU columns describe different threads doing the
work. Peak RSS (+52%) is the only cross-series memory figure that includes every
thread.

Honest detector for worker inheritance: `NODE_OPTIONS=--import` **is** inherited by
Worker threads in principle, which would duplicate files and double-count memory.
The candidate run reported `worker_sample_files = 0`, `sampled_threads = 2` (the
two sequential PTY processes, main thread each) and `sampled_processes = 2`, so no
duplicate process counting and no duplicated sampling occurred; per-isolate heap
stays unsampled, which is exactly what the `main_heap_peak` label says.

## Reproduce (portable; nothing machine-specific required)

Prerequisites: a **built** checkout (its `dist/` is what gets packed — the driver
never builds), Node 24.22.3, and npm 10.9.7 running under that Node. For offline
installs, prepare a cache seed directory containing `_cacache`.

```bash
# optional: exact same interpreter for npm as the pinned Node
export PATH="<node24-bin-dir>:$PATH"

python3 scripts/benchmark-workload.py \
    --repo <built-checkout> \
    --label <series-label> \
    --git-rev <base-or-artifact-rev> \
    --trials 12 --warmup 1 \
    --npm <node24-npm-or-npm> \
    --npm-cache-seed <cache-seed-dir> \
    --gate-packs <dir-with-reference-tarballs> \
    --out <results.json>
```

- `--npm-cache-seed <dir>` copies `<dir>/_cacache` into a private cache inside the
  run's own work dir and installs `--offline`; the seed is only read, never used as
  npm's cache path.
- `--gate-packs <dir>` hashes the freshly packed tarballs and aborts unless they
  are byte-identical to the reference artifacts (this is what pins the measured
  build when the source is uncommitted).
- `--install-only` resolves the launcher and prints the identity without running
  trials; useful to validate an environment before spending the trial budget.
- Results JSON carries `metadata` (identity, launcher, npm/cache, load average,
  tool versions), per-trial `stages`, `metrics`, `model_calls`, `completion`,
  `comparability`, and an `aggregate` block.

## Actionable limitations

1. **Delegation is the largest measured change.** The candidate adds ~1.6 s per
   delegated turn while its main thread sits idle, but the stage medians do not sum
   and this harness does not attribute the `trial_total` delta to one component.
   Profile candidates to look at next: worker start-up per role, the durable write
   path, and any polling or fixed delay between child completion and the root
   answer being displayed.
2. **Peak RSS grew ~52%** (234 → 355 MB) with only +0.09 s of start-up improvement.
   Worker isolates carry a fixed per-isolate cost; if that is intended, the report
   should state the expected number of workers and their footprint.
3. **Heap and ELU are not cross-series metrics** in this instrumentation. A fair
   comparison needs per-worker sampling (e.g. `prometheus`/`perf_hooks` inside each
   Worker and a flush at worker exit), otherwise only RSS and wall-clock are usable.
4. **Marker coverage differs.** The candidate does not render the child result on the
   selected entry, so the split `delegate_turn`/`handoff_tail` columns cannot exist
   for it, and its reopen anchor is `dokana_ready` while the baseline's is the
   replayed final. Both are recorded per trial rather than smoothed over.
5. **n=12 gives shape, not tails.** The aggregate indexes with
   `round(p * (n - 1))`, so for n=12 `p95` is the second-highest sample and `p99`
   equals the maximum. Any tail claim needs more trials or a different statistic.
6. **The host is shared.** Both series were run serially and the load average is
   recorded in each result file; compare medians and the model-request counters
   before believing a small delta (e.g. `deny_turn` −2.9% is within noise).
