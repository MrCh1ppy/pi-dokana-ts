import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const builtinTools = ['read', 'grep', 'find', 'ls', 'bash', 'powershell', 'edit', 'write'] as const;
const thinkingLevels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const messageTargets = ['parent', 'child'] as const;
const profileName = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;
const bundledAssets = new URL('./agents/', import.meta.url);

export type BuiltinTool = (typeof builtinTools)[number];
export type ThinkingLevel = (typeof thinkingLevels)[number];
export type MessageTarget = (typeof messageTargets)[number];

export interface ModelSelection {
  readonly provider: string;
  readonly id: string;
}

export interface RoleCapabilities {
  readonly spawnProfiles: readonly string[];
  readonly sendMessageTo: readonly MessageTarget[];
  readonly stopChildren: boolean;
}

export interface RoleProfile {
  readonly name: string;
  readonly prompt: string;
  readonly model?: ModelSelection;
  readonly thinking?: ThinkingLevel;
  readonly tools: readonly BuiltinTool[];
  readonly capabilities: RoleCapabilities;
}

export interface RoleConfiguration {
  readonly root: RoleProfile;
  readonly profiles: readonly RoleProfile[];
  getProfile(name: string): RoleProfile;
}

function invalid(location: string, message: string): never {
  throw new Error(`${location}: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    value !== null &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.getPrototypeOf(value) === Object.prototype
  );
}

function object(
  value: unknown,
  location: string,
  fields?: readonly string[],
): Record<string, unknown> {
  if (!isRecord(value)) invalid(location, 'expected an object');
  for (const field of Object.keys(value)) {
    if (fields && !fields.includes(field)) invalid(location, `unknown field ${field}`);
  }
  return value;
}

function matchingString(
  value: unknown,
  location: string,
  pattern: RegExp,
  expected: string,
): string {
  if (typeof value !== 'string' || !pattern.test(value)) invalid(location, `expected ${expected}`);
  return value;
}

function enumValue<T extends string>(value: unknown, location: string, choices: readonly T[]): T {
  const match = choices.find((choice) => choice === value);
  if (match === undefined) invalid(location, `expected one of ${choices.join(', ')}`);
  return match;
}

function uniqueList<T>(
  value: unknown,
  location: string,
  parse: (item: unknown, path: string) => T,
): readonly T[] {
  if (!Array.isArray(value)) invalid(location, 'expected an array');
  const items: readonly unknown[] = value;
  const parsed = items.map((item, index) => parse(item, `${location}[${index.toString()}]`));
  if (new Set(parsed).size !== parsed.length) invalid(location, 'duplicate entry');
  return Object.freeze(parsed);
}

function parseModel(value: unknown, location: string): ModelSelection {
  const model = object(value, location, ['provider', 'id']);
  return Object.freeze({
    provider: matchingString(
      model['provider'],
      `${location}.provider`,
      /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u,
      'a provider name',
    ),
    id: matchingString(
      model['id'],
      `${location}.id`,
      /^\S+$/u,
      'a non-empty model ID without whitespace',
    ),
  });
}

function parseCapabilities(value: unknown, location: string): RoleCapabilities {
  const capabilities = object(value, location, ['spawnProfiles', 'sendMessageTo', 'stopChildren']);
  const spawnProfiles = uniqueList(
    capabilities['spawnProfiles'],
    `${location}.spawnProfiles`,
    (item, path) => matchingString(item, path, profileName, 'a profile name'),
  );
  const sendMessageTo = uniqueList(
    capabilities['sendMessageTo'],
    `${location}.sendMessageTo`,
    (item, path) => enumValue(item, path, messageTargets),
  );
  const stopChildren = capabilities['stopChildren'];
  if (typeof stopChildren !== 'boolean') invalid(`${location}.stopChildren`, 'expected a boolean');
  if (spawnProfiles.length === 0 && (sendMessageTo.includes('child') || stopChildren)) {
    invalid(location, 'child communication and stopping require at least one spawn profile');
  }
  return Object.freeze({ spawnProfiles, sendMessageTo, stopChildren });
}

function readText(path: string): string {
  try {
    return readFileSync(path, 'utf8');
  } catch (cause) {
    throw new Error(`${path}: could not read role asset`, { cause });
  }
}

function readJson(path: string): unknown {
  const text = readText(path);
  try {
    const value: unknown = JSON.parse(text);
    return value;
  } catch (cause) {
    throw new Error(`${path}: invalid JSON`, { cause });
  }
}

/** Read only bundled assets or explicit file URLs. No cwd, environment, or code discovery. */
export function loadRoleConfiguration(
  options: { assetsDir?: URL; rootConfig?: URL } = {},
): RoleConfiguration {
  const assets = fileURLToPath(options.assetsDir ?? bundledAssets);
  const catalogPath = join(assets, 'catalog.json');
  const rootPath = options.rootConfig
    ? fileURLToPath(options.rootConfig)
    : join(assets, 'default-root.json');
  const catalog = object(readJson(catalogPath), catalogPath, ['profiles']);
  const definitions = object(catalog['profiles'], `${catalogPath}: profiles`);
  const profiles = new Map<string, RoleProfile>();

  for (const [name, definition] of Object.entries(definitions)) {
    const location = `${catalogPath}: profiles.${name}`;
    matchingString(name, location, profileName, 'a lowercase profile name');
    const fields = object(definition, location, ['model', 'thinking', 'tools', 'capabilities']);
    const model = Object.hasOwn(fields, 'model')
      ? parseModel(fields['model'], `${location}.model`)
      : undefined;
    const thinking = Object.hasOwn(fields, 'thinking')
      ? enumValue(fields['thinking'], `${location}.thinking`, thinkingLevels)
      : undefined;
    const tools = uniqueList(fields['tools'], `${location}.tools`, (item, path) =>
      enumValue(item, path, builtinTools),
    );
    const capabilities = parseCapabilities(fields['capabilities'], `${location}.capabilities`);
    const promptPath = join(assets, `${name}.md`);
    const prompt = readText(promptPath).trim();
    if (!prompt) invalid(promptPath, 'expected a non-empty prompt');

    profiles.set(
      name,
      Object.freeze({
        name,
        prompt,
        tools,
        capabilities,
        ...(model === undefined ? {} : { model }),
        ...(thinking === undefined ? {} : { thinking }),
      }),
    );
  }

  for (const profile of profiles.values()) {
    for (const child of profile.capabilities.spawnProfiles) {
      if (!profiles.has(child))
        invalid(
          `${catalogPath}: profiles.${profile.name}.capabilities.spawnProfiles`,
          `unknown profile ${child}`,
        );
    }
  }

  function getProfile(name: string): RoleProfile {
    return profiles.get(name) ?? invalid(catalogPath, `unknown profile ${name}`);
  }

  const selection = object(readJson(rootPath), rootPath, ['rootProfile']);
  const rootName = matchingString(
    selection['rootProfile'],
    `${rootPath}: rootProfile`,
    profileName,
    'a profile name',
  );
  const root = profiles.get(rootName) ?? invalid(rootPath, `unknown root profile ${rootName}`);
  return Object.freeze({ root, profiles: Object.freeze([...profiles.values()]), getProfile });
}

/** Resolve the exact configured pair, or inherit the already selected foreground model. */
export function resolveProfileModel<T extends object>(
  profile: RoleProfile,
  foreground: T | undefined,
  findModel: (provider: string, id: string) => T | undefined,
): T {
  if (!profile.model) return foreground ?? invalid(profile.name, 'no foreground model to inherit');
  const { provider, id } = profile.model;
  return findModel(provider, id) ?? invalid(profile.name, `model not found: ${provider}/${id}`);
}
