import assert from 'node:assert/strict';
import { globSync, readFileSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const root = fileURLToPath(new URL('../', import.meta.url));
const packages = ['engine', 'extension'] as const;
type Workspace = (typeof packages)[number];

function violations(workspace: Workspace, filename: string, text: string): string[] {
  const base = resolve(root, 'packages', workspace);
  const from = resolve(base, filename);
  const allowedDir = resolve(
    base,
    filename.startsWith('test/') ? 'test' : filename.startsWith('src/core/') ? 'src/core' : 'src',
  );
  const source = ts.createSourceFile(from, text, ts.ScriptTarget.Latest, true);
  const errors: string[] = [];

  function check(specifier: string): void {
    // This white-box test counts real history reads through startEngine without a public test hook.
    if (
      workspace === 'engine' &&
      filename === 'test/root.test.ts' &&
      (specifier === '../dist/core/durable.js' ||
        specifier === '../dist/pi/history.js' ||
        specifier === '../dist/sqlite/journal.js')
    )
      return;
    // This white-box test exercises the real child resource loader without a public test hook.
    if (
      workspace === 'engine' &&
      filename === 'test/child-resources.test.ts' &&
      specifier === '../dist/pi/child-resources.js'
    )
      return;
    if (specifier.startsWith('./') || specifier.startsWith('../')) {
      const path = relative(allowedDir, resolve(from, '..', specifier));
      const layer = filename.split('/')[1];
      if (
        workspace === 'engine' &&
        filename.startsWith('src/') &&
        (layer === 'pi' || layer === 'sqlite') &&
        !path.startsWith(`${layer}/`) &&
        !path.startsWith('core/')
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
        specifier !== 'node:module' &&
        (specifier !== 'node:sqlite' ||
          (workspace === 'engine' &&
            (filename.startsWith('src/sqlite/') || filename.startsWith('test/'))))) ||
      (specifier === `@dokana/${workspace}` && filename.startsWith('test/')) ||
      (workspace === 'engine' &&
        (filename.startsWith('src/pi/') || filename.startsWith('test/')) &&
        ['@earendil-works/pi-coding-agent', 'typebox'].includes(specifier)) ||
      (workspace === 'extension' &&
        (specifier === '@dokana/engine' || specifier === '@earendil-works/pi-coding-agent'))
    ) {
      return;
    }
    errors.push(`${filename}: forbidden module ${specifier}`);
  }

  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier))
        check(node.moduleSpecifier.text);
    } else if (ts.isImportTypeNode(node)) {
      if (ts.isLiteralTypeNode(node.argument) && ts.isStringLiteralLike(node.argument.literal))
        check(node.argument.literal.text);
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
