import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const packages = ['engine', 'extension'] as const;
type Workspace = (typeof packages)[number];

// Exact white-box edges for tests of real implementations without production test hooks.
const engineTestImports = new Map<string, readonly string[]>([
  ['test/root.test.ts', ['../dist/pi/history.js', '../dist/sqlite/journal.js']],
  ['test/child-resources.test.ts', ['../dist/pi/child-resources.js']],
  ['test/rpc.transport.test.ts', ['../dist/core/rpc.js']],
  ['test/metrics.unit.test.ts', ['../dist/core/metrics.js']],
  ['test/thread-isolation-child.ts', ['../dist/core/metrics.js', '@dokana/engine/host']],
  ['test/host.test.ts', ['@dokana/engine/host']],
  ['test/fixtures/host-fatal.ts', ['@dokana/engine/host']],
  [
    'test/manager.test.ts',
    [
      '../dist/core/mail.js',
      '../dist/core/rpc.js',
      '../dist/manager/api.js',
      '../dist/manager/client.js',
      '../dist/manager/manager.js',
      '../dist/runtime/protocol.js',
      '../dist/storage/client.js',
    ],
  ],
  ['test/storage-migration.test.ts', ['../dist/storage/client.js']],
  ['test/failure-evidence.test.ts', ['../dist/storage/client.js']],
  [
    'test/storage.unit.test.ts',
    [
      '../dist/core/engine.js',
      '../dist/core/mail.js',
      '../dist/core/rpc.js',
      '../dist/core/store.js',
      '../dist/core/wire.js',
      '../dist/sqlite/journal.js',
      '../dist/storage/client.js',
    ],
  ],
  [
    'test/runtime-worker.test.ts',
    ['../dist/host/main-root.js', '../dist/runtime/client.js', '../dist/runtime/protocol.js'],
  ],
  [
    'test/legacy/durable.ts',
    ['../../dist/core/engine.js', '../../dist/core/history.js', '../../dist/core/store.js'],
  ],
  [
    'test/legacy/index.ts',
    [
      '../../dist/core/engine.js',
      '../../dist/core/history.js',
      '../../dist/core/mail.js',
      '../../dist/core/store.js',
      '../../dist/pi/history.js',
      '../../dist/sqlite/journal.js',
      '../../dist/sqlite/writer.js',
    ],
  ],
  [
    'test/legacy/pi-driver.ts',
    [
      '../../dist/core/engine.js',
      '../../dist/core/mail.js',
      '../../dist/pi/child-resources.js',
      '../../dist/pi/driver.js',
    ],
  ],
]);

const piSdk = '@earendil-works/pi-coding-agent';

function engineLayerAllows(filename: string, path: string, typeOnly: boolean): boolean {
  const [, layer] = filename.split('/');
  const core = path.startsWith('core/') && path !== 'core/durable.js';
  if (filename === 'src/index.ts')
    return core || path === 'manager/api.js' || path === 'manager/manager.js';
  if (layer === 'host')
    return (
      core ||
      path.startsWith('host/') ||
      (filename === 'src/host/host.ts' &&
        ['manager/client.js', 'storage/client.js'].includes(path)) ||
      (filename === 'src/host/host.ts' && typeOnly && path === 'manager/api.js') ||
      (filename === 'src/host/main-root.ts' &&
        ['runtime/client.js', 'runtime/protocol.js', 'runtime/service.js'].includes(path))
    );
  if (layer === 'manager')
    return (
      core ||
      path.startsWith('manager/') ||
      ['runtime/client.js', 'runtime/protocol.js', 'storage/client.js'].includes(path)
    );
  if (layer === 'ui') return core || path.startsWith('ui/') || path === 'index.js';
  if (layer === 'runtime' || layer === 'storage') {
    if (filename === `src/${layer}/protocol.ts`)
      return core || (layer === 'runtime' && typeOnly && path === 'pi/worker-protocol.js');
    if (filename === `src/${layer}/client.ts`) return core || path === `${layer}/protocol.js`;
    return (
      core ||
      path.startsWith(`${layer}/`) ||
      (layer === 'runtime'
        ? path.startsWith('pi/')
        : path.startsWith('sqlite/') || path === 'pi/history.js')
    );
  }
  if (layer === 'pi' || layer === 'sqlite') return core || path.startsWith(`${layer}/`);
  return true;
}

function violations(workspace: Workspace, filename: string, text: string): string[] {
  const base = resolve(root, 'packages', workspace);
  const from = resolve(base, filename);
  const allowedDir = resolve(
    base,
    filename.startsWith('test/') ? 'test' : filename.startsWith('src/core/') ? 'src/core' : 'src',
  );
  const source = ts.createSourceFile(from, text, ts.ScriptTarget.Latest, true);
  const errors: string[] = [];

  function check(specifier: string, typeOnly = false, trustedPi = false): void {
    if (workspace === 'engine' && engineTestImports.get(filename)?.includes(specifier)) return;
    if (
      workspace === 'extension' &&
      filename === 'test/root-ui.unit.test.ts' &&
      specifier === '../dist/line-shell.js'
    )
      return;
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const path = relative(allowedDir, resolve(from, '..', specifier));
      if (
        workspace === 'engine' &&
        filename.startsWith('src/') &&
        !engineLayerAllows(filename, path, typeOnly)
      ) {
        errors.push(`${filename}: forbidden layer ${specifier}`);
        return;
      }
      if (
        /\.(?:js|mjs|cjs)$/u.test(specifier) &&
        !/[%?#\\]/u.test(specifier) &&
        path !== '..' &&
        !path.startsWith(`..${sep}`) &&
        !path.split(sep).includes('node_modules')
      )
        return;
    } else if (
      (specifier.startsWith('node:') &&
        isBuiltin(specifier) &&
        (specifier !== 'node:module' ||
          (workspace === 'engine' &&
            [
              'test/fixtures/worker-gate-preload.ts',
              'test/fixtures/failure-worker-preload.ts',
            ].includes(filename))) &&
        (specifier !== 'node:sqlite' ||
          (workspace === 'engine' &&
            (filename.startsWith('src/sqlite/') || filename.startsWith('test/'))))) ||
      (specifier === `@dokana/${workspace}` && filename.startsWith('test/')) ||
      (workspace === 'engine' &&
        (filename.startsWith('src/pi/') ||
          filename.startsWith('test/') ||
          (filename.startsWith('src/runtime/') &&
            !/^src\/runtime\/(?:client|protocol)\.ts$/u.test(filename))) &&
        [piSdk, 'typebox'].includes(specifier)) ||
      (workspace === 'extension' &&
        (specifier === '@dokana/engine' ||
          (specifier === '@dokana/engine/host' && filename === 'src/native-ui.ts') ||
          (specifier === piSdk && (typeOnly || trustedPi || filename.startsWith('test/')))))
    ) {
      return;
    }
    errors.push(`${filename}: forbidden module ${specifier}`);
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteralLike(node.moduleSpecifier)) {
        const clause = node.importClause;
        const elements =
          !clause?.name && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)
            ? clause.namedBindings.elements
            : undefined;
        const typeOnly =
          clause?.phaseModifier === ts.SyntaxKind.TypeKeyword ||
          (!!elements?.length && elements.every((item) => item.isTypeOnly));
        // Trusted CLI configuration may read the SDK's settings; this does not grant
        // access to SessionManager, ModelRuntime, or any SDK execution surface.
        const trustedPi =
          !!elements?.length &&
          elements.every((item) => {
            const name = (item.propertyName ?? item.name).text;
            return (
              item.isTypeOnly ||
              name === 'SettingsManager' ||
              (filename === 'src/native-ui.ts' &&
                ['HOSTED_INTERACTIVE_API_VERSION', 'InteractiveMode'].includes(name))
            );
          });
        check(node.moduleSpecifier.text, typeOnly, trustedPi);
      }
    } else if (ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier))
        check(
          node.moduleSpecifier.text,
          node.isTypeOnly ||
            (node.exportClause &&
              ts.isNamedExports(node.exportClause) &&
              !!node.exportClause.elements.length &&
              node.exportClause.elements.every((item) => item.isTypeOnly)),
        );
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal))
        check(node.argument.literal.text, true);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      errors.push(`${filename}: use ESM imports`);
    } else if (ts.isCallExpression(node)) {
      if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        errors.push(`${filename}: use ESM imports`);
      } else if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const [argument] = node.arguments;
        if (argument && ts.isStringLiteralLike(argument)) check(argument.text);
        else errors.push(`${filename}: dynamic imports must use a literal`);
      }
    }
    ts.forEachChild(node, visit);
  }

  for (const reference of [
    ...source.referencedFiles,
    ...source.typeReferenceDirectives,
    ...source.libReferenceDirectives,
  ]) {
    errors.push(`${filename}: forbidden triple-slash reference ${reference.fileName}`);
  }
  visit(source);
  return errors;
}

const rejected: [Workspace, string][] = [
  ['engine', 'import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";'],
  ['engine', 'export * from "@dokana/extension";'],
  ['extension', 'export * from "@dokana/engine/dist/index.js";'],
  ['extension', 'import "../../engine/src/index.js";'],
  ['extension', 'import "../../engine/dist/index.js";'],
  ['extension', 'type T = typeof import("../../engine/src/index.js");'],
  ['extension', 'await import(`../../engine/dist/index.js`);'],
  ['extension', 'await import(path);'],
  ['extension', 'import "../../../node_modules/@dokana/engine/dist/index.js";'],
  ['extension', 'import "./helpers";'],
];
for (const [workspace, text] of rejected)
  assert.equal(violations(workspace, 'src/example.ts', text).length, 1, text);
assert.deepEqual(
  violations('extension', 'src/example.ts', 'import "@dokana/engine"; import "./helpers.js";'),
  [],
);
assert.equal(violations('engine', 'src/core/example.ts', 'import "../pi/driver.js";').length, 1);
for (const layer of ['core', 'pi']) {
  for (const specifier of [
    'node:sqlite',
    '../core/../sqlite/journal.js',
    '../index.js',
    '@dokana/engine',
  ]) {
    assert.equal(
      violations('engine', `src/${layer}/example.ts`, `type T = typeof import("${specifier}");`)
        .length,
      1,
      specifier,
    );
  }
}
assert.equal(violations('extension', 'src/example.ts', 'import "node:sqlite";').length, 1);

for (const [filename, specifier] of [
  ['src/index.ts', './sqlite/journal.js'],
  ['src/index.ts', './pi/driver.js'],
  ['src/index.ts', './core/durable.js'],
  ['src/index.ts', './storage/client.js'],
  ['src/manager/manager.ts', '../runtime/worker.js'],
  ['src/manager/manager.ts', '../storage/worker.js'],
  ['src/manager/manager.ts', '../pi/history.js'],
  ['src/ui/controller.ts', '../sqlite/journal.js'],
  ['src/runtime/client.ts', './entry.js'],
  ['src/runtime/protocol.ts', '../pi/worker-protocol.js'],
  ['src/storage/client.ts', '../sqlite/journal.js'],
  ['src/storage/worker.ts', '../pi/driver.js'],
  ['src/runtime/worker.ts', '../sqlite/journal.js'],
  ['src/host/host.ts', '../runtime/worker.js'],
  ['src/host/main-root.ts', '../pi/driver.js'],
  ['test/other.test.ts', '../dist/core/rpc.js'],
  ['test/other.test.ts', '../dist/manager/client.js'],
  ['test/other.test.ts', '@dokana/engine/host'],
  ['test/rpc.transport.test.ts', '../dist/core/metrics.js'],
] as const) {
  assert.equal(
    violations('engine', filename, `import "${specifier}";`).length,
    1,
    `${filename}: ${specifier}`,
  );
}
assert.deepEqual(
  violations(
    'engine',
    'src/manager/manager.ts',
    'import "../runtime/client.js"; import "../runtime/protocol.js"; import "../storage/client.js";',
  ),
  [],
);
assert.deepEqual(
  violations(
    'engine',
    'src/runtime/protocol.ts',
    'export type { AgentEvent } from "../pi/worker-protocol.js";',
  ),
  [],
);
assert.deepEqual(
  violations('engine', 'test/rpc.transport.test.ts', 'import "../dist/core/rpc.js";'),
  [],
);
for (const source of [
  `import { createAgentSession } from "${piSdk}";`,
  `import { SettingsManager, SessionManager as Settings } from "${piSdk}";`,
  `await import("${piSdk}");`,
])
  assert.equal(violations('extension', 'src/cli.ts', source).length, 1);
assert.deepEqual(
  violations(
    'extension',
    'src/native-ui.ts',
    `import { InteractiveMode, HOSTED_INTERACTIVE_API_VERSION } from "${piSdk}"; import { startDokanaHost } from "@dokana/engine/host";`,
  ),
  [],
);
for (const [file, source] of [
  ['src/native-ui.ts', `import { InteractiveMode, createAgentSession } from "${piSdk}";`],
  ['src/native-ui.ts', `import * as pi from "${piSdk}";`],
  ['src/cli.ts', `import { InteractiveMode } from "${piSdk}";`],
  ['src/other.ts', 'import "@dokana/engine/host";'],
] as const)
  assert.equal(violations('extension', file, source).length, 1, source);
assert.deepEqual(
  violations(
    'extension',
    'src/cli.ts',
    `import { SettingsManager, type ExtensionContext } from "${piSdk}";`,
  ),
  [],
);

const errors = packages.flatMap((workspace) => {
  const cwd = resolve(root, 'packages', workspace);
  return globSync(['src/**/*.{ts,mts,cts,js,mjs,cjs}', 'test/**/*.{ts,mts,cts,js,mjs,cjs}'], {
    cwd,
  }).flatMap((filename) =>
    violations(workspace, filename, readFileSync(resolve(cwd, filename), 'utf8')),
  );
});
if (errors.length > 0) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
}
