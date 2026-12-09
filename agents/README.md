# Role catalog

`catalog.json` and the matching `<profile>.md` files are the source of truth
for built-in roles. A root selection file contains only `rootProfile`.
`default-root.json` selects Jester; `direct-alfred.json` selects the same Alfred
used by Jester, without redefining the catalog or prompts.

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

Run `node scripts/copy-agent-assets.mts` after compiling the extension with
`tsc -b`. The script copies this directory to `packages/extension/dist/agents/`;
the extension's existing `files: ["dist"]` includes it in `npm pack`. Wire that
command into the root build and before packaging on the integration branch. Do
not keep a separate hand-maintained catalog under `packages/extension/`.
