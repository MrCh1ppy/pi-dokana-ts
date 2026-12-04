# Recursive Pi SDK worker spike

From the repository root, with Node 22.19+ and an existing npm installation of Pi 1.7.0:

```sh
env -i PATH="$PATH" node worker-spike/src/verify.mjs "$(command -v pi)"
```

The verifier resolves the CLI symlink to locate the SDK. Without a CLI argument, set `PI_CODING_AGENT_PATH` to the SDK package directory. Direct imports of `worker.mjs` use that setting or Node's normal package resolution. The verifier prints its JSON summary to stdout and removes its `.verify-*` scratch directory. Pass `KEEP_SPIKE_TMP=1` inside `env` to retain the session files.

## Node protocol

`createWorkerPool(options).dispatch({task})` creates a logical root with `parentId: null` and immediately returns an acknowledgement with `jobId`. Await `pool.done(jobId)` for its final or use `runDelegation({task, ...options})` for a self-contained run. `getJob(id)` returns a snapshot. Options include `cwd`, `sessionDir`, `agentDir`, `onProgress`, and either a controlled `stream` or a Pi `model` and `modelRuntime`.

Every node gets the same system prompt and `delegate({task})` tool. Its initial `worker.task` includes `jobId`, `parentId`, and `task`. The tool binds the child's parent to the calling job, queues the child and returns a terminating acknowledgement. The pump waits for the current Pi turn to settle, disposes the session and releases its slot before starting the next queued slice. Each node can wait for one outstanding child and delegate again after that child returns.

A final carries `jobId`, `parentId`, and `result`. The pump checks the direct parent's pending child, queues that parent, reopens its exact Pi JSONL session, and sends `worker.event` with `triggerTurn: true`. For a null parent the external completion promise receives the final. The root can finish on its first input or repeat the same wait/resume cycle as any descendant.

## Verification

The controlled model counts down from 4 to 0 and asks for a second child at 2 after its first result arrives. Six nodes take eleven Pi turns, including five exact-file resumes. Assertions check every edge, the previous tool acknowledgement in restored history, each child event on disk, real `agent_settled` before disposal and release, and absence of overlapping slices. A model call trying to override `parentId` receives a Pi tool error. External dispatch rejects routing and result injection, and only root handles expose `done`.

The lifecycle probes hold the first assistant response to inspect first-write persistence, reopen custom messages, and check real tool batches. A terminating delegate alone takes one model request. Adding an ordinary tool in that batch takes two.

The scheduler currently executes one slice at a time. Tree construction depends on tool calls and parent IDs independently of that scheduling choice. Queue state and routing live in memory. Pi persists the conversation. Multi-slot execution, parallel siblings, restart recovery, retries, cancellation and real-provider behavior are outside this spike.
