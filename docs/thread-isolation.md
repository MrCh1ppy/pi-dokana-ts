# Runtime and Storage isolation experiment

Run with Node 24.22.3 after compiling just the engine and its tests:

```sh
./node_modules/.bin/tsc -b packages/engine/test
PI_OFFLINE=1 node --test --test-timeout=30000 \
  packages/engine/.test-dist/metrics.unit.test.js \
  packages/engine/.test-dist/thread-isolation.test.js
```

The integration test launches an isolated subprocess and uses `--import` to install test-only preloads on the **real** Runtime and Storage Worker entries. Each gate waits for 450 ms in a synchronous builtin, before the original builtin runs. A shared state word identifies the blocked thread and lets the test assert that the independent progress actually overlaps the wait. There is no gate command in the production RPC interface. Model traffic is restricted to a loopback fake provider.

## What progressed, and what waited

- **Runtime history read:** a real Runtime opened an existing v3 history containing 20,000 custom entries plus its header (7,360,738 bytes in the recorded run). The gate held `readFileSync` on the opened descriptor. While it was held, a separate engine's real Storage Worker returned a snapshot and its Runtime produced a text event through the Manager's UI subscription. The blocked engine's `openDokana` had not yet resolved. After release, the open completed. A subsequent user turn grew the same file by 1,330 bytes, retained the SHA-256 of the entire original byte prefix (including the final multibyte UTF-8 entry), and added a valid UTF-8 suffix containing `尾🙂`. Opening the grown file again preserved the session identity. This append/reopen check is outside the blocked timing window.
- **Storage transaction:** after Agent B's initial mail reached `context`, its next model response was held at the fake provider. Root then requested a spawn of C. A real Storage Worker was held immediately before SQLite `COMMIT`. Releasing B's model response produced B text in a Manager/UI subscription while COMMIT was still blocked. The Storage snapshot request, the spawn tool's completion, the durable `session:created` event, and C's dispatch remained pending. On release, the snapshot contained C and C reached the provider.

- **Live Runtime A (one binding):** after A spawned B, both were active under the same Manager and Storage Worker. A was held in Pi's synchronous `appendFileSync` on A's history, not at startup or in simulated RPC. The same Storage Worker acknowledged `inspect`, and B text arrived through the same Manager's UI subscription while A was still blocked. A's own run did not report successful settlement until the append was released.
- **Storage prefix verification during a live append (one binding):** B's `send_message` to A supplied A's confirmed byte extent and leaf to the Storage Worker. The fixture held Storage's first positional `readSync` in `readStableHistory`, after the reader had opened and sized the descriptor. An already-running A then appended its UTF-8 provider response (`A advances 尾🙂`) to that same file, and the UI subscription received A's text. The queued snapshot and the durable-send event had not resolved during the gate. After release, the read requested and actually consumed exactly **7,362,704 bytes**, even though A had appended **517 bytes** and advanced the file leaf while Storage was blocked. The delivered snapshot showed B's accepted prefix and leaf were the pre-append values. This history started at **7,360,741 bytes** with 20,000 entries plus a header; A's earlier turns account for the difference between its initial size and the confirmed watermark.

## Recorded telemetry

These are observations from one local run, not latency or memory targets. The heartbeat ticks every 10 ms. Delay, ELU and main heap/RSS below came from one **100 ms diagnostics window wholly inside** each gate, sampled at 10 ms resolution. Delay is the raw event-loop histogram interval (so an idle sample is near 10 ms); ELU is the window delta, not process lifetime utilization. Heartbeat counts are the ticks observed from gate detection until the final overlap assertion, not totals for all 450 ms.

| Observation                                  |                  Runtime history |                  Storage COMMIT |
| -------------------------------------------- | -------------------------------: | ------------------------------: |
| Worker synchronous wait                      |                           450 ms |                          450 ms |
| Main heartbeat ticks observed during overlap |                                9 |                              18 |
| Main delay p50 / p95 / p99 / max             | 10.12 / 12.17 / 12.17 / 12.17 ms | 9.90 / 10.61 / 10.61 / 10.61 ms |
| Main ELU                                     |                            5.64% |                           2.83% |
| Process RSS                                  |                          414 MiB |                         581 MiB |
| Main V8 heap used                            |                         86.4 MiB |                        93.4 MiB |
| Active Runtime + Storage Workers at gate     |                        4 (2 + 2) |                       3 (2 + 1) |
| Instrumented RPC including wait              |           Runtime prepare 991 ms |            Storage spawn 470 ms |
| Parent-observed wait                         |                    open 1,151 ms |   snapshot behind COMMIT 482 ms |

The two same-binding checks were also run together in a scratch build. Representative in-gate measurements:

| Observation                                  |               A's Runtime append |                                    Storage verification |
| -------------------------------------------- | -------------------------------: | ------------------------------------------------------: |
| Worker synchronous wait                      |                           450 ms |                                                  450 ms |
| Main heartbeat ticks observed during overlap |                               14 |                                                      13 |
| Main delay p50 / p95 / p99 / max             | 10.36 / 10.46 / 10.46 / 10.46 ms |                        10.26 / 10.38 / 10.38 / 10.38 ms |
| Main ELU                                     |                            1.71% |                                                   1.39% |
| Process RSS                                  |                          565 MiB |                                                 645 MiB |
| Main V8 heap used                            |                         43.9 MiB |                                                58.0 MiB |
| Active Runtime + Storage Workers at gate     |                        3 (2 + 1) |                                               3 (2 + 1) |
| Timed completion including gate              |              A settled in 456 ms | Storage history read max 476 ms; queued snapshot 485 ms |

After each wait in the startup-read and COMMIT checks the fixture sampled `Worker.getHeapStatistics()` once per still-live Worker. For the history scenario, Storage Workers used 8.6 and 17.2 MiB and Runtime Workers 51.9 and 56.7 MiB. For the COMMIT scenario, the Storage Worker used 9.0 MiB and sampled Runtime Workers used 52.9 and 50.0 MiB; by this later sample B had retired and C had started. These are V8 used-heap point samples, not peak or resident per-thread memory. RSS is process-wide and must not be treated as the sum of those heap samples.

The production sampler is opt-in, defaults to a 5-second report interval and 20 ms histogram resolution, and uses an unref'd report timer. `openDokana` can pass a timing sink to the Storage and Runtime clients. The test uses shorter report windows, but does not sample per token or ask Workers for heap stats on the critical path.

## Limits

This tests causal overlap and ACK ordering for four injected stalls, a synthetic history shape and small offline agent runs. The UI signal is the Manager-facing subscription and main-loop heartbeat, not a real terminal render or keypress-to-paint measurement. It does not measure real provider latency, SQLite disk/fsync latency, cold-versus-warm or repeated-run percentiles, sustained throughput, peak RSS, memory leaks, or deployment behavior. It does not exercise arbitrary corrupted JSONL or crash/power-loss recovery. The 450 ms is an injected delay, not an estimate of actual history parsing or commit cost.
