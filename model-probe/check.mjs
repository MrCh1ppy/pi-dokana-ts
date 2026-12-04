import { lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const report = console.log.bind(console);
for (const key of Object.keys(console)) {
  if (typeof console[key] === 'function') console[key] = () => {};
}
process.env.PI_OFFLINE = '1';

function fileExists(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

try {
  const dist = new URL('../', pathToFileURL(realpathSync(process.argv[2])));
  const { getAgentDir } = await import(new URL('config.js', dist));
  const { ReadOnlyAuthStorage } = await import(new URL('core/auth-storage.js', dist));
  const { ModelRuntime } = await import(new URL('core/model-runtime.js', dist));
  const dir = getAgentDir();
  const credentials = new ReadOnlyAuthStorage(join(dir, 'auth.json'));
  const counts = {
    storedCredentials: (await credentials.list()).length,
    customModelFiles: Number(fileExists(join(dir, 'models.json'))),
    projectSettingsFiles: Number(fileExists('.pi/settings.json')),
  };

  // ponytail: Only probe the stock catalog. Review nonempty configurations separately
  // before resolving credentials that might run commands or refresh OAuth tokens.
  if (Object.values(counts).some(Boolean)) {
    report(JSON.stringify(counts));
    process.exitCode = 2;
  } else {
    const settingsPath = join(dir, 'settings.json');
    const settings = fileExists(settingsPath)
      ? JSON.parse(readFileSync(settingsPath, 'utf8').replace(/^\uFEFF/, '')) : {};
    const runtime = await ModelRuntime.create({
      credentials, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false,
    });
    const available = await runtime.getAvailable(undefined, { signal: AbortSignal.timeout(10_000) });
    if (runtime.getError()) throw new Error();
    report(JSON.stringify({
      ...counts,
      defaultModelSelections: Number(Boolean(settings.defaultProvider && settings.defaultModel)),
      catalogChatModels: runtime.getModels().length,
      configuredAuthProviders: runtime.getProviders().filter(p => runtime.hasConfiguredAuth(p.id)).length,
      availableChatModels: available.length,
    }));
  }
} catch {
  report(JSON.stringify({ probeFailures: 1 }));
  process.exitCode = 1;
}
