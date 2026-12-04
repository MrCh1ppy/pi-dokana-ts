# Pi 1.7.0 delegation spike

## Reproduce

From this directory, using Node 22.19+ and an existing npm installation of Pi 1.7.0:

```sh
env -i PATH="$PATH" node integration/check.mjs "$(command -v pi)"
env -i PATH="$PATH" node worker-spike/src/verify.mjs "$(command -v pi)"
(cd root-spike && env -i PATH="$PATH" node smoke.mjs "$(command -v pi)")
```

The foreground extension submits a task and returns a receipt. The logical root lives in the worker pool and receives `worker.task` with `parentId: null`. It executes the same Pi tool, session and resume protocol as every descendant. The end-to-end test dispatches the submitted task, records progress without invoking the foreground model, and delivers the actual pool final once after navigation back to the origin branch. The foreground session accepts user input while the tree runs. Counts are four foreground requests and three tree requests.

The integration check runs one TAP test. Worker verification prints a JSON summary of the six-node tree, including a five-node path and a second child created after resume. Root smoke runs five TAP tests including its parent test. All three use real Pi SDK sessions with scripted local model responses: Pi's `fauxProvider` for integration and root smoke, and a controlled stream for worker verification. [Worker verification](worker-spike/README.md) · [Foreground smoke](root-spike/README.md)

## Separate read-only model probe

To inspect local model configuration and availability counts without making a model request:

```sh
node model-probe/check.mjs "$(command -v pi)"
```

This probe deliberately reads the current Pi configuration, unlike the isolated integration test. It prints counts only, does not write credentials or refresh the model catalog over the network, and exits `2` if stored credentials, custom model configuration, or project settings make the stock-catalog check inapplicable (`1` on probe failure). Availability here is local SDK preflight, not proof of successful inference. The probe is not part of the end-to-end run.

## Limits

The spike covers recursive delegation in headless, in-process sessions with one active worker slot. Pi conversation files can be reopened for a resume within the same run, but task state, scheduling, foreground branch ownership, and deduplication live in memory. There is no crash or restart recovery. The checks make no real model requests and include no manual or interactive TUI testing.
