# `@dokana/engine`: headless API

`openDokana(options)` opens and owns one persistent Dokana binding. The entry agent and each delegate use the same managed Pi runtime path. Embedders use the ESM package directly; no terminal UI, Pi extension hooks, or externally owned `AgentSession` is required.

```ts
import { openDokana, type RoleSpec, type RunOutcome } from '@dokana/engine';

const entry: RoleSpec = {
  name: 'local',
  prompt: 'Help the operator in this workspace.',
  tools: ['read', 'ls'],
  capabilities: { spawnProfiles: [], sendMessageTo: [], stopChildren: false },
};
const dokana = await openDokana({
  workspace: '/absolute/path/to/workspace',
  state: '/absolute/private/state',
  agentDir: '/absolute/private/agent',
  sessionDir: '/absolute/private/sessions',
  entry,
  profile(name) {
    throw new Error(`Unknown role: ${name}`);
  },
  // Choose an exact provider/model pair available in agentDir for roles
  // that omit model, e.g. defaultModel: { provider: '...', id: '...' }.
});
const finished = Promise.withResolvers<RunOutcome | 'fault'>();
const unsubscribe = dokana.subscribe((event) => {
  if (event.type === 'fault') finished.resolve('fault');
  if (event.type === 'run_end' && event.sessionId === dokana.root) {
    finished.resolve(event.outcome);
  }
});
try {
  await dokana.prompt(dokana.root, 'Read the project README.'); // admission only
  console.log(await finished.promise); // one run, on this new entry session
  console.log(await dokana.inspect());
} finally {
  unsubscribe();
  await dokana.close();
}
```

Use an existing workspace and configure a model in the private agent directory before running this example. The engine creates the state and session directories as needed. A long-lived client should handle faults and manage timeouts/cancellation. `inspect()` does not wait for completion.

- `workspace` identifies the real workspace. Use a private `state` for the journal, `agentDir` for trusted Pi configuration/credentials and `sessionDir` for new histories. `sessionFile` names the entry JSONL: reopen an existing file or initialize an absent file whose parent directory exists. Omit it to allocate a new file in `sessionDir`. `branchLeaf`, if supplied, is an entry ID in that existing file; otherwise the runtime opens the physical tip. The returned `root` is a logical session ID; `branch` is the scope anchor, not the live tip. The root session record in `inspect().sessions` exposes its history path for later reopen.
- `entry` is a trusted `RoleSpec`; `profile(name)` selects a trusted `RoleSpec` for a delegate or throws. `model` is an exact `{ provider, id }` selection, `thinking` is optional, and `tools` and `capabilities` specify allowed actions. An explicit unavailable model is an error, not an instruction to pick some other model. A profile name is data, not a path or authority to load code. For roles without an explicit model, set `defaultModel` or configure Pi defaults in `agentDir`; an explicitly configured entry model is also the fallback for delegates. Keep role and model configuration available for recovery.
- Optional `timing(name, durationMs)` receives operation timing samples for diagnostics; it is not a delivery event or a benchmark result.
- `prompt(sessionId, text)` admits operator input to the selected session; it is not durable inbox mail. `interrupt(sessionId)` requests interruption, not a completed rollback. `inspect()` returns `engineEpoch`, `sequence`, `sessions`, `messages`, `busy`, `runs`, and any `fault`. `subscribe(fn)` returns an unsubscribe function. `decide(messageId, 'retry' | 'abandon', reason)` returns the replacement ID on retry and `undefined` on abandon.
- Use the exported `sessionId(value)` and `messageId(value)` to parse ID strings at an input boundary; branding is not authorization. Do not use an event counter, model text, or a physical child history's Pi ID as a logical session address.

Events have a per-open `engineEpoch` and increasing `sequence`. Use `inspect()` to seed/resynchronize a projection, ignoring already reflected events from the same epoch and resetting on epoch changes. `session` and `message` changes describe committed state transitions; on mail, `sessionId` is the recipient. `run_start`, `text`, `tool_start`, `tool_end` and `run_end` carry `sessionId` and `generation`. A runtime generation can serve multiple runs, and a prompt can steer an existing run. Use the event sequence for ordering and reset the session’s text/outcome projection on each `run_start`, even within the same generation. `run_start` marks local run creation in the Manager, before worker admission; it is neither a durable acceptance nor an SDK acknowledgment. `run_end.outcome` is `success`, `failed` or `cancelled`; `inspect().runs` holds the latest projected run per session with a bounded text tail, not full history. For failed runs, both views include the same display-safe `reason`, never the raw provider error. Live notifications are not durable, are not replayed when a client subscribes, and are not a chat/input channel. Subscribe before taking the initial snapshot if the client must capture changes during initialization.

## Ownership and confirmation boundaries

| Owner                           | Responsibility                                                                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Manager (caller thread)         | Public API, policy and recipient routing, worker/run lifetimes, event and inspection projection. It does not host a Pi model session or write SQLite.                                                          |
| Storage Worker                  | Exclusive writer locks and SQLite journal, transactions, durable decisions and read-only JSONL verification. It does not run models or append history.                                                         |
| Agent Worker per active runtime | The Pi SDK session, actual model/tool execution and that runtime's JSONL writes. The entry runtime follows this path too. The workers are threads in the application's process, not an OS permission boundary. |
| Launcher/client                 | Selects trusted configuration, renders a view and sends human input/decisions through the public API. It is not a second session host or SQLite writer.                                                        |

The workspace/root-file writer lock spans branch selection and the lifetime of the binding. The journal is scoped by workspace, root Pi identity, root file and branch anchor. Use one state directory for a set of live histories; a different state directory has a different lock file.

Keep four confirmations separate:

1. **Transport sent:** a request was placed on a worker channel. This proves neither receipt nor execution.
2. **Durable accepted:** the storage transaction committed. Spawn commits the child's address and first letter together; send commits the envelope before returning `Submitted`. It does not imply the recipient ran or saw the message.
3. **Runtime accepted:** the receiving worker locally admits input or issues SDK steering. `await prompt(...)` is an admission boundary, not a model answer or a settlement guarantee. A subsequent runtime observation can mark attempted mail `context`; it alone is not proof of durable settlement.
4. **Settlement committed:** Storage independently verifies the matching **input** custom-message envelope and contents on the actual JSONL branch and commits the relevant input states, cursor and any automatic result together. Under the entry policy, verified context ACK can settle even if the run failed or was cancelled; an ACK cannot supply final answer text or imply model success. Under the delegate policy a successful nonempty result is required to settle its mail with a result to its creator. The result text comes from the current runtime’s settled event after a successful final assistant stop; Storage verifies the input evidence, not the result text against the JSONL. One committed result can link multiple processed inputs. Explicit sends are independent of automatic results.

## History verification

A live runtime reports `workspace`, physical JSONL file and Pi identity, active leaf, and a byte `prefix` watermark. Storage reads only that confirmed prefix, ending at a complete JSONL line, not through the current EOF: the same writer may already have appended more bytes. It checks identity, ancestry and matching custom-message evidence for the relevant branch/attempt. For mail accepted against a physical history, the journal records that file, Pi ID and verified prefix; a later proof must match that physical identity and not regress to a smaller prefix. Initializing a replacement physical history for one reviewed delivery does not transfer previously accepted mail from the old history to the new one. A null prefix is not a live confirmation of an empty file; offline recovery may read a complete quiescent file when no live extent is supplied. Malformed or short prefixes are not positive evidence. Verification assumes the runtime is the only writer; never edit, replace or concurrently append to a history behind it. A watermark is not a transaction across JSONL, SQLite and external tools, nor a performance claim.

## Faults, close and recovery

A known request denial means that request did not commit; it is distinct from an unknown outcome. A lost response, timeout, worker loss or other ambiguous mutation must not be blindly rerun. An isolated runtime failure emits `session_fault`, pauses that recipient, and retires its runtime; interrupted mail is marked for review as applicable. A binding-wide `fault` (such as uncertain storage state or unproven retirement) fences further execution and is also surfaced in inspection. Use `inspect()` for the available view (its durable portion can be a cached snapshot on fault), then `await close()` before attempting to reopen; a fault snapshot is not proof that an in-flight transaction did not commit. Keep the state and all referenced histories. Do not delete a writer lock or start a second writer against the same histories to bypass a fault.

**Live writer exclusion is not crash fencing.** While the Storage Worker is alive and holds the lock, a contender using the same state is rejected. If Storage itself dies, the OS can release that lock before old Agent Workers or external tools are safely stopped. There is no supervisor that makes this handoff safe. Do not start a contender until the old host has safely stopped/exited and any surviving external work is accounted for. An apparently free lock is not proof of that.

`close()` is asynchronous and may cancel active runs; it is not “wait for all work to succeed.” The engine attempts to quiesce active runtimes while processing legal settlement events, then closes runtimes before releasing the storage/writer fence. If runtime retirement is not proven, close rejects and does not intentionally release the writer fence. Repeated `close()` calls share the same shutdown outcome; they do not repair a rejected close. If shutdown cannot be confirmed, treat the binding as unavailable and stop the owning process before reopening. A normal application should await close on exit, not rely on process termination as its normal cleanup path.

Pending mail drains per recipient. Previously attempted delivery is not automatically repeated even if its JSONL is absent: absence does not rule out side effects. Unproven or interrupted work can enter `needs_review` and block that recipient, not other inboxes. Inspect history, attempt identity and external effects before calling `decide`: `abandon` records an operator decision; `retry` requires a safe/quiescent recipient and provable history as applicable, abandons the original, and creates a new ID linked by `retryOf`. An approved retry may initialize a new physical history only when the evidence permits it and no committed history would be replaced. A v3 unbound child of unknown provenance is not NEW just because it has no file. A committed result stays in its recipient's inbox and is not regenerated to recover its producer. This is single-writer recovery, not distributed exactly-once execution.

The previous `openEngine` / `openBoundEngine`, `piDriver`, `rootObserved()` / `rootSettled()` and `dokana:event` host-binding instructions describe the legacy release. They are not the standalone public API. See the [migration guide](../../docs/migration-v4.md) before opening v3 state.
