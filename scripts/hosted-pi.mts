import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  constants,
  copyFileSync,
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const name = '@earendil-works/pi-coding-agent';
const version = '1.9.0';
const url = `https://registry.npmjs.org/${name}/-/pi-coding-agent-${version}.tgz`;
const integrity =
  'sha512-ktE3RzkYPjKoxJAOU6cthRjE9BtRmEvhEB9LCPCyQBjZfQgflcBLCHV6bf+d+Ng2Rxm5rg+bkYuRkmDcgBH4oA==';
const defaultPatch = join(root, 'patches', `pi-coding-agent-${version}-hosted.patch`);
const installed = join(root, 'node_modules', name);
const usage = `Usage: node scripts/hosted-pi.mts [--patch FILE] [--upstream OFFICIAL_TGZ] COMMAND
  DOKANA_PI_UPSTREAM can provide the pinned official tarball instead of downloading it.
  pack [NEW_OUTPUT_DIR]  Write a hosted .tgz and digest JSON (default: new temp dir)
  verify HOSTED_TGZ     Rebuild and compare the archive and its digest JSON (same npm version)
  apply                Patch only this checkout's node_modules installation
  check                Require this checkout's installed dist to match the patched dist`;

function sha256(data: Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

function treeDigest(dir: string, skipDist = false): string {
  const hash = createHash('sha256');
  function visit(base: string): void {
    for (const entry of readdirSync(join(dir, base)).sort()) {
      if (skipDist && !base && entry === 'dist') continue;
      const relative = base ? `${base}/${entry}` : entry;
      const path = join(dir, relative);
      const stat = lstatSync(path);
      if (stat.isDirectory()) visit(relative);
      else if (stat.isFile()) {
        hash.update(JSON.stringify([relative, stat.mode & 0o111, sha256(readFileSync(path))]));
      } else throw new Error(`Not a regular file or directory: ${path}`);
    }
  }
  if (!lstatSync(dir).isDirectory()) throw new Error(`Not a directory: ${dir}`);
  visit('');
  return hash.digest('hex');
}

function run(file: string, args: string[], cwd: string, input?: Buffer): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_') && key !== 'TAR_OPTIONS'),
  );
  const result = spawnSync(file, args, {
    cwd,
    input,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: {
      ...env,
      LC_ALL: 'C',
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CEILING_DIRECTORIES: dirname(cwd),
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw new Error(`${file} failed: ${(result.stderr || result.stdout).trim()}`);
  return result.stdout + result.stderr;
}

function extract(tgz: string, destination: string): string {
  mkdirSync(destination);
  run('tar', ['-xzf', tgz, '--no-same-owner', '-C', destination], destination);
  return join(destination, 'package');
}

function patchDist(pkg: string, patch: Buffer): void {
  const outsideDist = treeDigest(pkg, true);
  // Git uses all context by default, but can relocate a hunk. Reject even an exact-context offset.
  const args = ['-c', 'apply.ignoreWhitespace=false', 'apply', '--whitespace=nowarn', '--verbose'];
  function apply(...options: string[]): void {
    const diagnostics = run('git', [...args, ...options, '-'], pkg, patch);
    if (/Hunk #\d+ succeeded at .*\(offset /.test(diagnostics)) {
      throw new Error(`Patch hunk offset is not allowed:\n${diagnostics.trim()}`);
    }
    if (/^warning:/m.test(diagnostics)) throw new Error(diagnostics.trim());
  }
  apply();
  if (treeDigest(pkg, true) !== outsideDist) throw new Error('Patch must change only dist/');
  apply('--reverse', '--check'); // Check the hunk coordinates in both directions.
}

function applyInstalled(pkg: string, baseDigest: string, patchedDigest: string, apply: boolean) {
  if (realpathSync(installed) !== join(realpathSync(root), 'node_modules', name)) {
    throw new Error('Installed Pi must be inside this checkout (not a symlink)');
  }
  if (
    sha256(readFileSync(join(installed, 'package.json'))) !==
    sha256(readFileSync(join(pkg, 'package.json')))
  ) {
    throw new Error(`Installed ${name} does not have the official ${version} package.json`);
  }
  const dist = join(installed, 'dist');
  const actual = treeDigest(dist);
  if (actual === patchedDigest) return;
  if (!apply) throw new Error('Installed dist does not match the hosted patch; run apply');
  if (actual !== baseDigest)
    throw new Error('Installed dist is not pristine; reinstall before applying');

  // Stage on the same filesystem. Preserve the original if the second rename fails.
  const stage = mkdtempSync(join(installed, '.hosted-pi-'));
  const backup = join(stage, 'original');
  let preserveBackup = false;
  try {
    const replacement = join(stage, 'dist');
    cpSync(join(pkg, 'dist'), replacement, { recursive: true });
    renameSync(dist, backup);
    preserveBackup = true;
    try {
      renameSync(replacement, dist);
    } catch (error) {
      // If rollback itself fails, leave the backup in stage for manual recovery.
      renameSync(backup, dist);
      preserveBackup = false;
      throw error;
    }
    preserveBackup = false;
  } finally {
    if (!preserveBackup) rmSync(stage, { recursive: true, force: true });
  }
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(usage);
    return;
  }
  if (process.version !== 'v24.22.3') throw new Error('Node 24.22.3 is required');
  let patchPath = defaultPatch;
  let upstream = process.env['DOKANA_PI_UPSTREAM'];
  while (args[0] === '--patch' || args[0] === '--upstream') {
    const option = args.shift();
    const file = args.shift();
    if (!file || file.startsWith('--')) throw new Error(usage);
    if (option === '--patch') patchPath = resolve(file);
    else upstream = resolve(file);
  }
  const [command, target, ...extra] = args;
  if (
    extra.length ||
    !['pack', 'verify', 'apply', 'check'].some((item) => item === command) ||
    (command === 'verify' && !target) ||
    (target && (command === 'apply' || command === 'check'))
  ) {
    throw new Error(usage);
  }

  const patch = readFileSync(patchPath);
  const work = mkdtempSync(join(tmpdir(), 'hosted-pi-work-'));
  try {
    const official = join(work, 'official.tgz');
    if (upstream) copyFileSync(resolve(upstream), official);
    else
      run(
        'curl',
        [
          '-q',
          '--fail',
          '--silent',
          '--show-error',
          '--location',
          '--proto',
          '=https',
          '--retry',
          '2',
          '--retry-all-errors',
          '--max-time',
          '120',
          '--output',
          official,
          url,
        ],
        work,
      );
    if (
      `sha512-${createHash('sha512').update(readFileSync(official)).digest('base64')}` !== integrity
    ) {
      throw new Error(`Official tarball integrity mismatch (expected ${integrity})`);
    }
    const pkg = extract(official, join(work, 'source'));
    const dist = join(pkg, 'dist');
    const baseDigest = treeDigest(dist);
    patchDist(pkg, patch);
    const distSha256 = treeDigest(dist);
    if (distSha256 === baseDigest) throw new Error('Patch does not change dist/');
    const digests = { name, version, url, integrity, patchSha256: sha256(patch), distSha256 };

    if (command === 'apply' || command === 'check') {
      applyInstalled(pkg, baseDigest, distSha256, command === 'apply');
      console.log(JSON.stringify(digests, null, 2));
      return;
    }

    // Run the npm CLI under this exact Node even if `node` on PATH is a different version.
    const npm = run('sh', ['-c', 'command -v npm'], work).trim();
    run(
      process.execPath,
      [
        npm,
        'pack',
        './source/package',
        '--ignore-scripts',
        '--offline',
        '--workspaces=false',
        '--global=false',
        '--pack-destination',
        work,
        '--cache',
        join(work, 'npm-cache'),
      ],
      work,
    );
    const packed = join(work, `earendil-works-pi-coding-agent-${version}.tgz`);
    const unpacked = extract(packed, join(work, 'packed'));
    if (
      treeDigest(join(unpacked, 'dist')) !== distSha256 ||
      sha256(readFileSync(join(unpacked, 'package.json'))) !==
        sha256(readFileSync(join(pkg, 'package.json')))
    ) {
      throw new Error('npm pack output does not match the patched dist and official manifest');
    }
    const tarballSha256 = sha256(readFileSync(packed));
    const record = `${JSON.stringify({ ...digests, tarballSha256 }, null, 2)}\n`;
    if (command === 'verify' && target) {
      if (
        sha256(readFileSync(target)) !== tarballSha256 ||
        readFileSync(`${target}.json`, 'utf8') !== record
      ) {
        throw new Error('Hosted archive or digest JSON does not match the verified rebuild');
      }
      console.log(record.trimEnd());
      return;
    }
    const output = target ? resolve(target) : mkdtempSync(join(tmpdir(), 'hosted-pi-'));
    if (target) mkdirSync(output);
    const artifact = join(output, `earendil-works-pi-coding-agent-${version}-hosted.tgz`);
    try {
      copyFileSync(packed, artifact, constants.COPYFILE_EXCL);
      writeFileSync(`${artifact}.json`, record, { flag: 'wx' });
    } catch (error) {
      rmSync(output, { recursive: true, force: true });
      throw error;
    }
    console.log(artifact);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`hosted-pi: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
