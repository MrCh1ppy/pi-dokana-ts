# `@dokana/extension`: standalone launcher and role configuration

The package keeps its historical name but supplies the standalone `pi-dokana` launcher. The launcher selects trusted role and model configuration and uses `@dokana/engine` for input, interruption, inspection and review. The npm bin points to `dist/cli.js`; the terminal is not a separate Pi host or journal writer. See the [private install instructions](../../README.md#install-in-a-private-environment).

## Configuration

| Source                        | Purpose                                                                                                                                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Working directory             | Workspace identity. Launch from the intended workspace, with the same canonical path on reopen.                                                                                                                                             |
| `PI_CODING_AGENT_DIR`         | Pi user configuration directory for model defaults, registry and credentials (`settings.json`, `models.json`, `auth.json`). Defaults to `~/.pi/agent`. Use a dedicated private directory for testing.                                       |
| `PI_DOKANA_STATE_DIR`         | Private location for Dokana state (default: `<agentDir>/dokana`). Keep it consistent on resume.                                                                                                                                             |
| `PI_CODING_AGENT_SESSION_DIR` | Directory for newly allocated histories. Defaults to `<agentDir>/dokana-sessions/jester/<sha256 of canonical workspace path>` (the default path keeps the historical `jester` component).                                                   |
| `PI_DOKANA_ASSETS`            | Absolute path to a trusted alternative role asset directory. Omit it to use the packaged `dist/agents/` catalog and prompts.                                                                                                                |
| `PI_DOKANA_CONFIG`            | Absolute path to a trusted root selection JSON file. It contains only `rootProfile`. `default-root.json` chooses Jester; point to `direct-alfred.json` to start as Alfred. Use a separate physical root history for a different entry role. |
| `--session PATH`              | Select an existing root JSONL, or initialize a new file at an unused path. Without `--session`, a new history is allocated, not automatically resumed.                                                                                      |
| `--branch-leaf ID`            | Select an entry in the existing root JSONL; requires `--session`. Omit it for the physical tip.                                                                                                                                             |

The environment path overrides must be absolute. The old `PI_DOKANA_AGENT_DIR` is accepted as a fallback; if both agent-directory variables are set, they must agree. `pi-dokana --help` shows launch flags.

For example, in the private install from the root README, start direct Alfred using a separate root file:

```sh
PI_DOKANA_CONFIG="$DOKANA_APP/node_modules/@dokana/extension/dist/agents/direct-alfred.json" \
  "$DOKANA_APP/node_modules/.bin/pi-dokana" --session "$DOKANA_APP/alfred.jsonl"
```

The catalog is `catalog.json` and one nonempty Markdown prompt per profile (`<name>.md`). Each profile lists built-in `tools` and `capabilities` (`spawnProfiles`, `sendMessageTo`, `stopChildren`), and may specify `model: { "provider": "…", "id": "…" }` and/or `thinking`. IDs are exact; an unavailable explicit pair is an error, not a fallback. If no model is specified, the engine uses its configured default selection/Pi defaults rather than an independent foreground Pi session. Configure credentials separately; they do not belong in the catalog.

The role tree is Jester → Alfred → Oracle, Explorer, Low Worker, Medium Worker and Frontend Worker. Deep Worker exists in the bundled catalog but is not on a bundled spawn allowlist. Jester has only collaboration tools; Alfred has `ls`, `find` and `bash` in addition to collaboration, with shell use restricted to read-only inspection by its prompt. Those policies are not OS isolation. The engine applies trusted role tools/capabilities to each runtime, including the entry. It does not discover workspace settings, extensions, prompt templates, skills or agent instructions for either entry or delegates, and a model's profile argument cannot load code.

Make catalog changes in a private copied asset directory or in the source `agents/` directory followed by a build. The build copies the source catalog and prompts into `packages/extension/dist/agents/`; source edits do not change an already installed tarball. Do not add the standalone package to Pi's `settings.json` packages or load it with `pi -e`. The foreground-extension section of the source [role catalog README](../../agents/README.md) describes the older integration, including foreground-model inheritance; use the standalone defaults and command above instead.

## Operate

Wait for `Dokana ready` to see the entry role, root ID and branch anchor (`-` for no anchor). Ordinary input goes to the selected session; `/select root` or `/select ID` changes that target and the displayed run output within the currently open binding. `[run-start …]` marks local creation of a new run for the selected session, not durable acceptance or the start of a provider turn. `/inspect` shows the session tree and mail/review state, `/interrupt` requests cancellation of the selected session’s run, and `/help` lists commands. Use `/retry ID REASON` or `/abandon ID REASON` only after inspecting a reviewed message; `ID` here is a **message** ID, not a session ID. `/quit` closes the binding. A relayed agent message is never a human terminal command.

To reopen the same binding, keep the workspace, state directory, root file and branch anchor. To change the root file or branch, quit and reopen explicitly with `--session` and, if needed, `--branch-leaf`; `/select` does not switch storage scope. Reopen recovers context and inbox state; it does not promise to redraw the old transcript in the terminal.

## Changing releases

Use the launcher for interactive UI; use [the headless API](../engine/README.md) for programmatic clients. Inspect application state before retrying mail: a terminal acknowledgment is not proof of a model answer or external effects. Let the application close before opening the binding elsewhere or making a backup. If the previous install used a shell alias/wrapper to launch stock Pi, or added the old extension to regular Pi settings, treat those as legacy configuration and review them separately. Do not point a legacy launcher at a v4 journal; see [migration and rollback](../../docs/migration-v4.md).
