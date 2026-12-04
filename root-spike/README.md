# Pi 1.7.0 root extension smoke test

Run from `root-spike` with Node 22.19+ and the existing npm-installed Pi 1.7.0 on `PATH`:

```sh
env -i PATH="$PATH" node smoke.mjs "$(command -v pi)"
```

Expected TAP summary: `# tests 5`, `# pass 5`, `# fail 0` (four scenarios and their parent). The runner checks the installed SDK and `pi-ai` versions and loads `root-extension.ts` by filename through Pi's `DefaultResourceLoader`. It uses in-memory settings/history, a project-local scratch directory cleaned in `finally`, and Pi's scripted `fauxProvider` registered through `pi.registerProvider`. No installation, external credentials, or external model requests are needed.

The assertions check real Pi tool execution, provider request counts and contents, and SDK session-tree entries:

- The foreground session returns an accepted receipt. `terminate: false` makes a second provider request with the receipt. `terminate: true` ends the turn for a single-tool batch.
- A new user prompt reaches the provider while a task is pending. Task progress writes a custom entry and stays outside model context.
- Wrong session/job IDs are ignored. While on a sibling branch **sharing the receipt**, a valid result neither changes the leaf nor starts the model. Selecting the original tip delivers one custom message and triggers one model request. Duplicate input before and after delivery does not deliver again.
- A result arriving during an active user model call is held until Pi settles, then starts its own request.

## Foreground adapter

The registered foreground tool `spike_submit({ task, terminate })` returns a receipt with `{ sessionId, jobId }`. These IDs identify a UI submission. The integration listener creates a logical root via `pool.dispatch({task})` and correlates its completion to the receipt. Only pool jobs participate in recursive delegation.

| Channel | Direction | Payload |
| --- | --- | --- |
| `root-spike:submit` | Foreground → listener | `{ handle: { sessionId, jobId }, task }` |
| `root-spike:progress-update` | Listener → foreground | `{ sessionId, jobId, text }` |
| `root-spike:finished` | Listener → foreground | `{ sessionId, jobId, text }` |

The submit listener queues the root and returns promptly. Echo both receipt IDs back unchanged. After the foreground turn settles, progress entries belong to the selected origin branch. The first valid result waits for that branch and an idle session. The extension pins the departing tip on navigation so a sibling sharing an older receipt stays undisturbed.

This smoke test drives the adapter bus directly. The workspace integration test connects it to an actual worker pool. Branch ownership and deduplication last for the current live foreground session. Interactive rendering, retries and durable delivery are outside the spike.
