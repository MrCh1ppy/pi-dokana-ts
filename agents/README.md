# Role catalog

`catalog.json` and the matching `<profile>.md` files are the source of truth
for built-in roles. A root selection file contains only `rootProfile`.
`default-root.json` selects Jester; `direct-alfred.json` selects the same Alfred
used by Jester, without redefining the catalog or prompts.

The single bundled catalog uses the models and thinking levels from the
[OpenCode Dokana defaults](https://github.com/MrCh1ppy/opencode-dokana/blob/2dde14a82bb203091c1578db715e800c7ef2895d/opencode-dokana.default.toml),
with prompts adapted to Pi's asynchronous messaging. Jester delegates only to
Alfred; Alfred can delegate to Oracle, Explorer, Low Worker, Medium Worker and
Frontend Worker. Deep Worker is defined but not on any spawn allowlist: Pi's
`/dokana allow` grants delegation for the current binding, not per-call approval
for Deep Worker. Pi does not implement OpenCode's external-directory or skill policies.

Each profile declares built-in `tools` and `capabilities`: which profile names
it can spawn, whether it can message its `parent` or a direct `child`, and
whether it can stop direct children. An optional `model` uses separate
`provider` and `id` fields. Omit it to inherit the foreground model; an explicit
pair that the model registry cannot resolve is an error, not a fallback. An
optional `thinking` selects a Pi thinking level; an omitted level does not
override the host's default. To add a role, add a catalog entry and its Markdown
prompt, then reference that role where intended. No engine change is needed.

## Extension integration

`loadRoleConfiguration()` reads the packaged assets relative to the extension
module. To select direct Alfred, pass the explicit `rootConfig` file URL for
`direct-alfred.json` in those assets. To supply a different catalog, pass an
explicit `assetsDir` file URL. The loader does not search the working directory,
evaluate configuration code, or fall back from missing or malformed files.
Choose configuration sources explicitly; do not treat an untrusted project's
files as authority to grant capabilities.

For the installed CLI, `PI_DOKANA_CONFIG` can select the absolute path to the
bundled `direct-alfred.json`; use a separate session file for that entry point.
To customize the catalog, copy the bundled `dist/agents/` to a trusted private
directory and set `PI_DOKANA_ASSETS` to its absolute path. Unset both overrides
to use the bundled Jester default. Configure model credentials separately in Pi.

Use `roles.root` and `roles.getProfile(name)` to configure a session, and call
`resolveProfileModel(profile, foregroundModel, (provider, id) => registry.find(provider, id))`
before opening it. Use `profile.prompt`, `profile.thinking`, and `profile.tools`
for session settings. The host must enforce `profile.capabilities` when exposing
**and when handling** `spawn_agent(profile, message)`, `send_message(target,
content)`, and `stop_agent(target)`. Check actual parent/direct-child ownership
and active status before delivery or stopping. A root has no parent, even if
its selected profile can message a parent when delegated. Do not treat a role's
tools, prompt, or a relayed message as user authorization for a side effect.
The loader does not perform these runtime checks or map the tool names to the
engine's controls.

## Distribution

The build and typecheck scripts run `node scripts/copy-agent-assets.mts` after
compilation. The script replaces `packages/extension/dist/agents/` with this directory;
the extension's `files: ["dist"]` includes it in `npm pack`. Do not keep a
separate hand-maintained catalog under `packages/extension/`.

Run `npm run test:pty` to exercise the installed Jester entry point with an
isolated loopback model. `DOKANA_TEST_DIRECT_ALFRED=1 npm run test:pty` verifies
the alternative root selection, including denied Deep Worker access.
