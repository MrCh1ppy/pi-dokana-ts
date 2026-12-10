# Pi Dokana

Pi Dokana runs a tree of Pi agents in a standalone `pi-dokana` terminal application. It uses the same asynchronous, headless engine API for the entry role and its delegates. The default entry is Jester, which can delegate to Alfred; Alfred can delegate to Oracle, Explorer, Low Worker, Medium Worker and Frontend Worker. There is no separate daemon. SQLite records collaboration state, and Pi JSONL records each agent's conversation.

**Upgrading an existing installation?** Read the [v3 → v4 migration and rollback guide](docs/migration-v4.md) before opening old state. Rehearse on a copy and back up SQLite and JSONL together. The standalone launcher does not bind to an existing foreground Pi process.

## Install in a private environment

Use Node **24.22.3** and the Pi SDK/peer **1.9.0**. From a development checkout, install locked dependencies, build both workspaces, and pack both artifacts into a **new** installation directory:

```sh
npm ci
npm run build
umask 077
export DOKANA_APP="$(mktemp -d)"
npm pack --workspaces --pack-destination "$DOKANA_APP"
(
  cd "$DOKANA_APP"
  npm init -y
  npm install ./dokana-engine-0.0.0.tgz ./dokana-extension-0.0.0.tgz @earendil-works/pi-coding-agent@1.9.0
  npm ls @earendil-works/pi-coding-agent
)
export PI_CODING_AGENT_DIR="$DOKANA_APP/agent"
export PI_DOKANA_STATE_DIR="$DOKANA_APP/state"
export PI_CODING_AGENT_SESSION_DIR="$DOKANA_APP/sessions"
unset PI_DOKANA_AGENT_DIR PI_DOKANA_ASSETS PI_DOKANA_CONFIG
mkdir -p "$PI_CODING_AGENT_DIR"
```

Configure credentials and any custom providers in this private Pi agent directory. Check the exact provider/model pairs in the [bundled catalog](agents/catalog.json); if necessary, copy the installed `@dokana/extension/dist/agents/` directory to a trusted location, edit its `catalog.json`, and point `PI_DOKANA_ASSETS` at that absolute path. From the intended workspace, launch:

```sh
"$DOKANA_APP/node_modules/.bin/pi-dokana" --session "$DOKANA_APP/root.jsonl"
```

Use the same workspace, state directory and root session file to resume. Do not open the same live session from regular Pi, a second state directory, or another tool. Use a local filesystem with working SQLite locks. The package name `@dokana/extension` is retained; do not add it to Pi's `settings.json` `packages` list or load it with `pi -e`. If upgrading a local installation, remove the old Pi package hook from the relevant settings separately. The old foreground binding's `steeringMode: all` setup is not a standalone launcher prerequisite.

See the [launcher and role configuration guide](packages/extension/README.md) and the [headless engine API](packages/engine/README.md).

## Operate

- Collaboration tools are `spawn_agent(profile,message)`, `send_message(target,content)` and `stop_agent(target)`, subject to the active role and parent/direct-child relationships. A role selector or a relayed message is not user authorization. Stopping a child with live descendants is refused; stop from the leaves up. Tool restrictions are **not** an OS sandbox.
- Use `/inspect` to check the session tree, mail states and any `needs_review` items before deciding whether to retry or abandon. A review blocks only its recipient's inbox. Retry creates a linked replacement ID and **can repeat external effects**. A run ending, a message entering context and a result being committed are different facts.
- Use `/quit` and let the engine close before moving or backing up state. On contention, close the other writer; do not delete lock files. On a fault, inspect what committed before retrying. See [engine recovery](packages/engine/README.md#faults-close-and-recovery).

## Development and release

Install the pinned Python formatter with `pipx install ruff==0.15.20` and keep `ruff` on `PATH`. Prettier is pinned in npm. `npm run format` writes formatted sources and `npm run format:check` checks them. After `npm ci`, `npm run check` checks formatting, compiles, copies role assets, checks types and module boundaries, lints, and runs unit/integration tests. Run `npm run test:pty` separately on Linux with Python 3 (`pty`, `sqlite3`); it is designed to exercise installed tarballs with temporary state and a loopback provider. The npm installation step needs registry access or a populated cache supplied via `DOKANA_NPM_CACHE=/absolute/path/to/cache`. The local fixture does not need provider credentials.

From a built checkout, `scripts/pi-dokana` runs that checkout’s compiled CLI and leaves the workspace and configuration to the same launcher as the packaged npm bin. Invoke it by path from your intended workspace; copying just the wrapper out of the checkout does not install the application.

Building or committing in a development checkout does not update an installed tarball, the separate local release checkout, or `~/.local/share/pi-dokana`. To release, bring reviewed changes into the release checkout, install from its lock file, rebuild both packages (including copied role assets and compiled worker entries), and validate the installed artifacts separately before switching an entry point. An existing local shell wrapper or Pi package setting can still target the previous foreground-binding release; inspect it explicitly rather than assuming a build changed it. Nothing here publishes to npm or modifies a user's install automatically.

To uninstall a private tarball installation, quit it, archive its private state and histories if needed, and run `npm uninstall @dokana/extension @dokana/engine` in the installation directory. Remove any local aliases/links separately and unset its dedicated environment variables before running ordinary Pi. Uninstalling need not delete data.
