# Pi Dokana

Dokana binds the existing Pi foreground session to a tree of in-process agents. By default Jester delegates to Alfred, and Alfred can delegate to Oracle, Explorer, Low Worker, Medium Worker and Frontend Worker. Identified custom messages carry information, not new user requests or grants. SQLite records the inboxes; no daemon is required.

## Verify

Install the pinned Python formatter with `pipx install ruff==0.15.20` and keep `ruff` on PATH. Prettier is locked in npm. `npm run format` formats the hand-written files; `npm run format:check` only checks them. The Node runner reports unit and integration counts separately. For a hands-on failure trace run **`npm run test:pty`**: it prints the packaging and TUI phases, preserves the loopback provider's original exception, and names the expected terminal event on timeout. It invokes the installed artifacts rather than a mocked factory.

Use Node 24.22.3 and Pi 1.9.0. Run `npm ci && npm run check`. This builds the public entries, copies `agents/` into the extension's `dist/agents/`, type-checks the code and fixtures, lints, checks module boundaries, and runs isolated tests. Run `npm run test:pty` separately on Linux with Python 3 (`pty`, `sqlite3`). It installs both packed tarballs together with Pi into a fresh project, then drives the installed interactive CLI with a temporary HOME, workspace and loopback model. Installation needs registry access or `DOKANA_NPM_CACHE=/absolute/path/to/populated-cache` for offline npm installation. Neither suite needs provider credentials.

## Install in a private environment

From the repository root, using a **new installation directory**:

```sh
umask 077
export DOKANA_APP="$(mktemp -d)"
npm run build
npm pack --workspaces --pack-destination "$DOKANA_APP"
(
  cd "$DOKANA_APP"
  npm init -y
  npm install ./dokana-engine-0.0.0.tgz ./dokana-extension-0.0.0.tgz @earendil-works/pi-coding-agent@1.9.0
  npm ls @earendil-works/pi-coding-agent
)
export PI_CODING_AGENT_DIR="$DOKANA_APP/agent"
export PI_DOKANA_AGENT_DIR="$PI_CODING_AGENT_DIR"
export PI_DOKANA_STATE_DIR="$DOKANA_APP/state"
mkdir -p "$PI_CODING_AGENT_DIR"
node --input-type=module -e 'import {writeFileSync} from "node:fs"; writeFileSync(process.env.PI_CODING_AGENT_DIR+"/settings.json", JSON.stringify({steeringMode:"all",packages:[process.env.DOKANA_APP+"/node_modules/@dokana/extension"]}),{flag:"wx"})'
```

Configure the providers and explicit model IDs in the [bundled role catalog](agents/catalog.json) in this private Pi environment before launching. Unavailable model IDs fail at selection, with no fallback. From the intended workspace launch `"$DOKANA_APP/node_modules/.bin/pi" --session "$DOKANA_APP/root.jsonl"`. Both packages must resolve the same Pi peer. The package's `pi.extensions` manifest loads the built extension; do not also load that entry with `-e`. Keep the same state directory, workspace and session file to resume. `--no-session` cannot provide durable recovery.

**Queue precondition:** the stock host consumes one steering input at a time by default. The extension API cannot set or inspect the live agent's steering mode. Dokana checks effective settings at binding and refuses if they do not say `all`. Use the stock CLI with these settings **before startup**. Do not override the mode in `/settings`, project configuration or another extension during the binding. Restart after configuration changes. Without the matching dedicated directory variables the extension only provides setup guidance; it does not take over ordinary Pi's tools.

## Operate

- Delegation tools are available according to the active binding's role capabilities. State the actual task and limits in your request; tool availability is not user authorization. Jester has only collaboration tools. Alfred also has `ls`, `find` and `bash`, with `bash` limited to read-only inspection by its role prompt. Oracle and Explorer are read-only; workers have edit, write and shell tools. Deep Worker is defined but cannot be delegated to with the bundled catalog. Model tool restrictions are **not** an OS sandbox; install only trusted extensions and profiles.
- The collaboration tools are `spawn_agent(profile,message)`, `send_message(target,content)` and `stop_agent(target)`. A child and its initial message are committed together. Caller identity comes from the binding, not arguments. Stop a direct child only after its descendants have stopped; a refusal lists the blocking IDs and does not cancel anyone. Relayed text cannot run a human command.
- `/dokana inspect` shows logical addresses, parentage, messages, attempts and review IDs. `/dokana retry ID reason` and `/dokana abandon ID reason` are human decisions. Inspect the history and possible effects first: retry creates a new ID and **can repeat external effects**. A review blocks only its recipient's inbox.
- `PI_DOKANA_ASSETS` selects a trusted catalog/prompt directory. `PI_DOKANA_CONFIG` selects a root JSON file, for example the installed `dist/agents/direct-alfred.json`. Use absolute paths. See [role configuration](agents/README.md).

## Diagnostics and removal

Use a local filesystem with working SQLite locks. A writer lock covers the workspace/root file across all branches; each inbox database is scoped to the workspace, root identity, file and branch anchor. Ordinary leaf growth does not change that key. On `database is locked`, close the other writer; never unlink a live lock. Locks end on close or process death. Do not drive the same root from multiple state directories. Trusted host scripts may subscribe with `pi.events.on('dokana:event', listener)` to inspect bindings, inbox changes and run/tool activity. Notifications are not chat messages or a durable audit log.

Only matching custom-message details and body on the active JSONL branch prove context insertion. `rootSettled()` takes no outcome argument and ACKs that evidence regardless of an error or abort, which is not model success. Child completion still requires a successful child result. Settlement is a separate transaction. An unproven root context entry enters `needs_review` rather than settling; `/dokana inspect` always shows it. Only an interactive binding with UI emits a warning; headless runs do not pop UI. Inspect the attempt and history before a manual retry or abandon. Legacy user prompts are not accepted as new-format delivery evidence. Preserve JSONL and SQLite together; there is no distributed exactly-once guarantee. See [engine recovery](packages/engine/README.md).

To uninstall, quit all bound processes, remove the extension package path from the **dedicated** `settings.json`, and run `npm uninstall @dokana/extension @dokana/engine` in the installation directory. Unset `PI_DOKANA_*` and the dedicated `PI_CODING_AGENT_DIR` before using regular Pi. Archive private histories and state before deciding whether to delete them; uninstall does not require deleting history.
