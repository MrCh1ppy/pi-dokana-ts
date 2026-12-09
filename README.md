# Pi Dokana

This branch currently contains the engineering foundation, not a session engine.
Use the Node version in `.nvmrc` (24.22.3), then run:

```sh
npm ci
npm run check
```

`check` builds and type-checks the project references, runs typed ESLint with zero
warnings, enforces workspace import boundaries, and runs the isolated tests. CI
uses the same command. To inspect the distributable packages, run
`npm run build && npm pack --workspaces --dry-run`.

- `@dokana/engine` is Pi-independent. `@dokana/extension` may import the engine
  and the Pi SDK through their public package entries only. Use explicit `.js`
  suffixes for local `.ts` imports. Package entries export ESM and declarations
  from `dist/`.
- Put production TypeScript in `packages/<workspace>/src/` and Node test-runner
  files in `packages/<workspace>/test/**/*.test.ts`. Tests use public package
  entries and may use local fixtures inside `test/`. Compiled tests are separate
  from `dist/`; they are not packaged. Root maintenance scripts live in `scripts/`.
- `npm test` uses a fresh temporary working directory, HOME, Pi config, and
  SQLite state directory with an allowlisted environment. The offline host test
  invokes the lockfile's `@earendil-works/pi-coding-agent@1.8.0` CLI, not a user
  installation, and makes no model requests.

The extension projects use ESNext/Bundler resolution and DOM types because the
Pi 1.8.0 dependency tree publishes JSON declaration imports without NodeNext
attributes, and `@google/genai` declarations reference DOM names. Declarations
are still checked; the boundary checker requires runtime suffixes and the
offline CLI test exercises the built output under Node.
