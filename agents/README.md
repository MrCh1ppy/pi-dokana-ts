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

The build and typecheck scripts run `node scripts/copy-agent-assets.mts` after
compilation. The script copies this directory to `packages/extension/dist/agents/`;
the extension's `files: ["dist"]` includes it in `npm pack`. Do not keep a
separate hand-maintained catalog under `packages/extension/`.

## Optional OpenCode preset

[OpenCode Dokana defaults](https://github.com/MrCh1ppy/opencode-dokana/blob/2dde14a82bb203091c1578db715e800c7ef2895d/opencode-dokana.default.toml) supply all eight model pairs and thinking levels in [opencode/catalog.json](opencode/catalog.json). The prompts adapt the same revision to Pi's asynchronous messaging. The original three-role preset remains the default.

After installing the package as described in the [setup guide](../README.md), run these commands in the same shell. Copy the preset once into a new private directory so local edits survive upgrades.

```sh
export PI_DOKANA_ASSETS="$(mktemp -d "$PI_CODING_AGENT_DIR/opencode.XXXXXXXX")"
cp -R "$DOKANA_APP/node_modules/@dokana/extension/dist/agents/opencode/." "$PI_DOKANA_ASSETS/"
unset PI_DOKANA_CONFIG
```

Save the resulting absolute path for subsequent launches. Match the provider names and model IDs in the private catalog to your Pi registry before starting. Configure credentials separately in Pi. Unknown explicit model pairs fail at selection. Provider support for thinking levels varies.

```sh
# Run from the intended workspace. This preset opens Alfred directly.
"$DOKANA_APP/node_modules/.bin/pi" --session "$DOKANA_APP/opencode-alfred.jsonl"
```

Alfred is the default and cannot spawn Jester. To opt into Jester later, set `PI_DOKANA_CONFIG="$PI_DOKANA_ASSETS/jester.json"` and start a separate session file. Jester delegates to Alfred. Alfred can call Oracle, Explorer, Low Worker, Medium Worker and Frontend Worker. Both coordinators have only collaboration tools. Oracle and Explorer use read, grep, find and ls. Workers also have edit, write and bash. These tools can change the host. Use a trusted workspace and isolate the process where needed. Pi does not reproduce OpenCode's external-directory or skill policies here.

`/dokana allow` enables delegation for the current binding. It cannot enforce OpenCode's per-call approval for Deep Worker. The role is defined but excluded from Alfred's spawn list. Prompt instructions about scope do not enforce approvals. To return to the basic preset, unset `PI_DOKANA_ASSETS` and `PI_DOKANA_CONFIG` and restart with the original session file.

Run `DOKANA_TEST_DIRECT_ALFRED=1 npm run test:pty` to exercise this preset with an isolated loopback model. The test checks direct Alfred startup, denied Deep Worker access, Explorer delegation, recovery and tree navigation.
