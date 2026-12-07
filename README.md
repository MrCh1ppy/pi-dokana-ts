# pi-dokana

A Pi extension with **Jester** in the foreground, **Alfred** coordinating background engineering, and **Specialists** for scoped work. Jester answers directly when it can and hands off authorized engineering work to Alfred otherwise.

Ask Jester in ordinary conversation to hand off work, using a saved session and a supported provider model. When Jester calls `delegate`, the extension records the request, returns a model-visible `Task accepted: <runId>` receipt, and ends that foreground turn. The foreground can accept more input while the pool works. When a terminal result is ready, the extension waits for an idle foreground on the submitting branch, posts a `pi-dokana:result` message, and **starts a new foreground model turn** to integrate it. The receipt is not the final answer.

`task_status` reads the journal without waking workers or changing its state. It is a model tool, not a slash command.

- **Jester — current branch:** With no arguments, lists root runs whose effective anchor is on the current branch, using the same branch rule as result delivery. An anchor starts at the request entry and can advance as the owning branch settles. A sibling that shares an old receipt but not the effective anchor cannot see the run or its descendants. Delivered runs remain queryable on their owning branch.
- **Workers — own subtree:** With no arguments, lists the calling worker's direct children. A worker cannot query its own run, ancestors, siblings, or unrelated trees. Alfred can see its Specialists; current leaf roles have no children, so their listing is empty.

In either scope, `{"runId":"…"}` selects an authorized run, `"tree":true` includes descendants of the selection (or expands the default listing), and `taskId` filters the authorized result. Unknown and unauthorized `runId` values are rejected.

Each row includes task/run IDs, parent, `role` (the persisted worker role ID, or `null` for pre-role runs), status, `waitingFor`, `activeAttempt`, `delivery`, `terminal`, and up to ten `recentEvents` in sequence order. `createdAt` is the task's stored creation time; `updatedAt` is the timestamp of the latest event recorded for that run, not of a query or a change to another run. New events store ISO 8601 UTC timestamps in `at`. For a legacy event `at` is `null` (unknown); `updatedAt` is also `null` when the latest event has no timestamp or there are no events. Existing journals are upgraded without backfilling or rewriting those rows.

`activeAttempt` is set only while the run is `running`. A child delivery is `pending` while its parent still waits on it and `consumed` once the journal assigns it to a resumed parent attempt. That is not proof that a model read the result, or that the foreground received it. `terminal` reflects the persisted run state, independently of delivery.

## Try it interactively

Use the **Node.js build of Pi 1.8.0** and Node **22.19.0 or newer**. The journal uses Node's built-in `node:sqlite` (`DatabaseSync`); no SQLite CLI or native npm SQLite add-on is needed. Node 22 may print an experimental SQLite warning. Use the Node build, not the Bun standalone executable.

From this checkout, in a terminal:

```sh
pi -e ./index.ts --model kimi-coding/k3-256k --name dokana-demo
```

`-e` loads the extension for this invocation without installing it. The bundled Node CLI supplies the extension's SDK dependencies; `npm ci` is **not required for this use**. The extension reapplies Jester's two-tool list at session start, after branch navigation, and before each model turn, so Pi does not leave historical coding tools active. Foreground tool flags do not change worker tool lists or sandbox any role. Use a trusted working directory and Pi configuration.

For a real `kimi-coding/k3-256k` request, configure Pi's `Kimi For Coding` provider with an authorized `KIMI_API_KEY` or use Pi's `/login` with an eligible Kimi Code subscription. The selected model must be available to that credential and account; a catalog entry or successful selection does not establish entitlement. Workers use the same foreground provider registry for streaming, so real requests use its configured credentials and can incur charges. The offline regression does not verify account access.

Try these prompts in order:

1. `What is 7 × 8?` — ordinary conversation with Jester.
2. `Ask Alfred to read README.md and summarize how to resume a pending task. Do not edit any files.` — background work via Jester's `delegate`.
3. `What's the status of the tasks on this branch?` — Jester can look up progress without starting a worker.

Give Jester enough context to hand Alfred a self-contained task, including the authorized scope and a stopping condition. A request is queued only when Jester successfully calls `delegate`.

## Exit and resume

- Use `/session` to find the foreground session's JSONL path and ID. Exit with `/quit` or `Ctrl+D` on an empty editor. The pool runs inside Pi, not as a daemon: normal shutdown waits for the currently active worker turn to settle and leaves pending work for the next launch.
- Reopen **the same saved foreground session** with the extension loaded and the same state directory. For example, replace `/path/to/session.jsonl` with the path from `/session`:

  ```sh
  pi -e ./index.ts --model kimi-coding/k3-256k --session '/path/to/session.jsonl'
  ```

- Alternatively, pass `--resume` instead of `--session` and pick the saved session, or use `/resume` inside Pi with the extension already loaded. `--continue` selects the latest session for the current directory, so use it only if that is the session you want. If you left the submitting branch, return to it with `/tree`. Do not start a new session, fork, or use `--no-session` if you intend to recover pending work.

## State, isolation, and permissions

| Data | Location |
| --- | --- |
| Foreground conversation, task requests, branch anchors, and delivered results | Pi's foreground JSONL session. Pi defaults to `~/.pi/agent/sessions/`, grouped by working directory; `/session` shows the actual file. |
| Pool tasks, run states, and child deliveries | `<base>/<scope>/journal.sqlite` and its SQLite `-wal`/`-shm` sidecars while present. |
| Worker conversations | `<base>/<scope>/nodes/*.jsonl`. A worker waiting for a child reopens its own transcript to consume the child result. |

`<base>` defaults to `.pi-dokana` under the session's working directory. Set `PI_DOKANA_STATE_DIR` to override it; relative values resolve against that working directory. `<scope>` is the hex SHA-256 of `JSON.stringify([resolvedWorkingDirectory, foregroundSessionId])`. Keep the same working directory, session ID, and resolved state location across restarts; the database stores worker transcript paths. Do not open the same pool in two Pi processes, share it across machines, or move it while work is pending.

The extension requests `0700` when creating state and worker directories. It does not tighten existing permissions or encrypt the journal or transcripts. Use a private, user-owned location outside shared directories and a restrictive `umask` (for example, `077`) for new files. Task text, model outputs, and errors can be stored locally and sent to the configured provider. Keep state, sessions, and credentials out of Git.

### Role matrix

All roles get `task_status`. In the table, **read tools** are `read`, `grep`, `find`, and `ls`; **coding tools** are the read tools plus `bash`, `edit`, and `write`.

| Role | Other tools | Allowed `delegate` targets |
| --- | --- | --- |
| `jester` | `delegate` | `alfred` (default if omitted) |
| `alfred` | Coding tools, `delegate` | `explorer`, `oracle`, `low-worker`, `medium-worker`, `frontend-worker` (explicit `role` required) |
| `oracle` | Read tools | None |
| `explorer` | Read tools, `bash` (prompt restricts it to read-only inspection) | None |
| `low-worker` | Coding tools | None |
| `medium-worker` | Coding tools | None |
| `frontend-worker` | Coding tools | None |
| `deep-worker` | Coding tools | None; registered but not dispatchable |
| Legacy worker (`null`) | `delegate` | Legacy worker only, by omitting `role` |

`deep-worker` is registered but deliberately excluded from every allowlist: the upstream role expects an approval gate, which this Pi extension does not implement. Alfred cannot target itself or Jester. Existing pre-role runs and their descendants keep their legacy permissions on replay; new named roles cannot delegate to them.

Workers run in the same Node process with separate Pi sessions. `runtime/host-node.mjs` applies the policy in `runtime/roles.mjs` for the role recorded in the journal, including on resume. Pi's `grep` and `find` require `rg` and `fd`/`fdfind`, respectively; install them on `PATH` for offline use.

Workers do not load foreground history, extensions, skills, or project context and do not open their own credential store. Each worker uses Pi's current foreground model and provider registry when its session opens, including a model selected via `--model`; there is no per-role model routing. `delegate` requires a saved foreground session and a provider model with a registry stream, not an `unknown` or virtual model. Tool and context isolation is not an OS, filesystem, or network sandbox: `bash` (including Explorer's) runs with your Pi process's access; its read-only rule is a prompt constraint, not shell enforcement. Pass necessary context in the task without putting secrets in it.

## Recovery and limits

- Each foreground session has a serial pool with one active worker turn. Alfred (or a legacy worker) can have only one outstanding child. The journal records the child result before the pool reopens the parent's original transcript and injects it. Alfred can then delegate the next child or finish and return its combined result to Jester. There is no background service, parallel sibling scheduling, automatic worker retry, or task management UI (including cancellation).
- On restart, the pool picks up queued work and durable child deliveries. A run left `running` is marked **`needs_review`** because its outcome is uncertain; it is not automatically replayed. For a root task the foreground can receive that status instead of an answer. A parent receives a terminal child status, including failure or `needs_review`, rather than waiting for a successful answer. Review the worker transcript and journal after exiting Pi before deciding whether to submit a fresh task.
- A `pi-dokana:result` already in the foreground transcript is not posted again. If its automatic follow-up has neither a normal text reply nor a matching successful delegation receipt before the next prompt on that branch, Pi shows a **`needs_review`** warning on resume or when returning to that branch. This is separate from a worker's `needs_review` state: the result is available, but the foreground request may already have been sent or charged. The extension does not retry it. To integrate manually, ask the current model: `Integrate the saved result for task <id> into your answer without running the task again.` If the result is the final entry in `/tree`, selecting it moves its text into the editor; include that text with your instruction (or copy it from `/tree` if the editor already contains text). This manual prompt is a new request and may incur a charge.
- The pool's owner check uses only a PID for liveness. After a crash, the OS can reuse that PID for an unrelated process; `Pool already owned` does not prove another Pi owns the pool. Confirm whether the actual Pi process is still using that scope and, if so, quit it normally. If an unrelated live PID is blocking recovery, leave it alone and retry when the PID is no longer in use. Do not kill a process based on the PID alone, clear the owner row, or remove SQLite sidecars. Keep the original scope intact for recovery; if you only need to start unrelated work now, start a new foreground session with its own scope.
- The journal and Pi transcripts are separate stores. Recovery and result deduplication are not an exactly-once guarantee for every possible crash window, nor do they undo provider requests already made. Use the demo with small tasks that are safe to repeat.

To stop using the extension, quit Pi and omit `-e ./index.ts` next time. Nothing was installed into Pi by `-e`. Once Pi is closed, you can remove the checkout and its local `node_modules` if no longer needed. To discard persisted data, delete the intended pool scope from the base directory (including its SQLite sidecars and worker transcripts) and separately delete the foreground session via Pi's session picker if desired. Deleting the pool removes its recorded outcomes; do not resume an old foreground session with the extension expecting the deleted state to be recovered.

## Offline regression

On a POSIX system with `SIGKILL`, run from the repository root. Install the lockfile-pinned npm dependencies on a clean checkout; these provide the **Pi 1.7.0 SDK** and its npm `pi` executable for SDK tests, not the daily-use Pi 1.8.0 CLI. Pass the latter explicitly so npm's local `node_modules/.bin/pi` does not shadow it:

```sh
npm ci
PI_CLI="$(command -v pi)" npm run test:all
```

| Command | Coverage |
| --- | --- |
| `npm test` | `runtime/host-test.mjs` checks the exact role matrix and delegation validation, plus Jester delegation through the real SDK, branch-scoped status and delivery, request replay and deduplication, and the warning for an interrupted follow-up. `worker-spike/src/journal-test.mjs` checks status scope, timestamps, legacy migration, and SQLite recovery (including a killed writer and `needs_review`); `worker-spike/runtime/pool-test.mjs` checks the persistent pool and the one-outstanding-child rule. |
| `npm run test:spikes` | `integration/check.mjs`, `worker-spike/src/verify.mjs`, and `root-spike/smoke.mjs` exercise the original in-memory delegation spike via the local npm Pi 1.7.0 SDK. The runner enters `root-spike/` for its smoke test. |
| `npm run test:cli -- "$(command -v pi)"` | Runs the standalone extension in the external Node CLI against a loopback `kimi-coding` endpoint. Checks Jester's tool list across session switches and runs Jester → Alfred → Oracle, Explorer, and Low Worker serially, including actual tool calls, permission denials, scratch-file changes, persisted roles and result injection, and `task_status` across the three levels before Jester integrates the result. A second check covers read-only status and foreground/worker authorization in a legacy recursive tree. |
| `npm run test:sigkill` | `worker-spike/runtime/sigkill-recovery-test.mjs` kills the SDK host after Oracle's result is durable but before Alfred resumes. Restart must reopen the same Alfred transcript with its role's tools and consume the result without rerunning Oracle. |

Regression commands use scratch state and do not read your Pi credentials or contact a real model provider. For successful offline `grep` and `find` checks, put `rg` and `fd`/`fdfind` on `PATH`. If a helper is missing, the test still calls the corresponding tool and verifies Pi's missing-dependency error without downloading anything. The loopback CLI check is not a manual TUI or real-provider test. The separate `model-probe/check.mjs` inspects the user's local Pi configuration and is deliberately excluded. For the old in-memory implementation, see [worker verification](worker-spike/README.md) and [foreground smoke](root-spike/README.md).
