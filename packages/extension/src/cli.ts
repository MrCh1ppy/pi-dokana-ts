#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { loadRoleConfiguration } from './role-config.js';

function absolute(value: string | undefined, name: string) {
  if (value !== undefined && !isAbsolute(value)) throw new Error(`${name} must be absolute`);
  return value;
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean', short: 'h' },
      session: { type: 'string' },
      'branch-leaf': { type: 'string' },
      'line-shell': { type: 'boolean' },
    },
  });
  if (values.help) {
    console.log(
      'Usage: pi-dokana [--session FILE [--branch-leaf ID]] [--line-shell]\n\nNative Pi is the default; use /help inside the UI. --line-shell is a diagnostic mode.',
    );
    return 0;
  }
  if (values.session === '' || values['branch-leaf'] === '')
    throw new Error('Session path and branch leaf cannot be empty');
  if (values['branch-leaf'] !== undefined && values.session === undefined)
    throw new Error('--branch-leaf requires --session');

  const native = values['line-shell']
    ? undefined
    : await import('./native-ui.js').catch((error: unknown) => {
        if (
          error instanceof SyntaxError &&
          error.message.includes('HOSTED_INTERACTIVE_API_VERSION')
        )
          throw new Error('pi-dokana requires the hosted Pi patch (API v1)', { cause: error });
        throw error;
      });
  native?.checkHostedPi();

  const workspace = await realpath(process.cwd());
  const piAgent = absolute(process.env['PI_CODING_AGENT_DIR'], 'PI_CODING_AGENT_DIR');
  const legacyAgent = absolute(process.env['PI_DOKANA_AGENT_DIR'], 'PI_DOKANA_AGENT_DIR');
  if (piAgent && legacyAgent && resolve(piAgent) !== resolve(legacyAgent))
    throw new Error('PI_CODING_AGENT_DIR and PI_DOKANA_AGENT_DIR must match');
  const agentDir = resolve(piAgent ?? legacyAgent ?? join(homedir(), '.pi/agent'));
  const state =
    absolute(process.env['PI_DOKANA_STATE_DIR'], 'PI_DOKANA_STATE_DIR') ?? join(agentDir, 'dokana');
  const workspaceHash = createHash('sha256').update(workspace).digest('hex');
  const sessionDir =
    absolute(process.env['PI_CODING_AGENT_SESSION_DIR'], 'PI_CODING_AGENT_SESSION_DIR') ??
    join(agentDir, 'dokana-sessions', 'jester', workspaceHash);
  const assets = absolute(process.env['PI_DOKANA_ASSETS'], 'PI_DOKANA_ASSETS');
  const rootConfig = absolute(process.env['PI_DOKANA_CONFIG'], 'PI_DOKANA_CONFIG');
  const roles = loadRoleConfiguration({
    ...(assets ? { assetsDir: pathToFileURL(assets) } : {}),
    ...(rootConfig ? { rootConfig: pathToFileURL(rootConfig) } : {}),
  });

  const options = {
    workspace,
    state,
    agentDir,
    sessionDir,
    entry: roles.root,
    ...(values.session ? { sessionFile: resolve(workspace, values.session) } : {}),
    ...(values['branch-leaf'] ? { branchLeaf: values['branch-leaf'] } : {}),
  };
  if (native) return native.runNativeUI({ ...options, profiles: roles.profiles });

  const signals = new AbortController();
  const abort = () => {
    signals.abort();
  };
  const watched = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  for (const signal of watched) process.on(signal, abort);
  try {
    const { openDokana } = await import('@dokana/engine');
    const { runLineShell } = await import('./line-shell.js');
    const engine = await openDokana({ ...options, profile: (name) => roles.getProfile(name) });
    return await runLineShell(engine, roles.root.name, {
      input: process.stdin,
      write: (text) => process.stdout.write(text),
      error: (text) => process.stderr.write(text),
      signal: signals.signal,
    });
  } finally {
    for (const signal of watched) process.off(signal, abort);
  }
}

let status: number;
try {
  status = await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  // eslint-disable-next-line no-control-regex -- strip untrusted terminal controls
  console.error(`pi-dokana: ${message.replace(/[\u0000-\u001f\u007f-\u009f]/gu, ' ')}`);
  status = 1;
}
if (status !== 0) {
  // A failed disposal may deliberately retain workers/the writer fence. Exiting is
  // required to release the OS lock; drain diagnostics before the explicit exit.
  process.exitCode = status;
  const timer = setTimeout(() => process.exit(status), 250);
  await Promise.all(
    [process.stdout, process.stderr].map(
      (stream) =>
        new Promise<void>((done) => {
          stream.write('', () => {
            done();
          });
        }),
    ),
  );
  clearTimeout(timer);
  process.exit(status);
}
