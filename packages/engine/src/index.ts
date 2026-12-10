export * from './core/engine.js';
export { agentMessage, readDelivery } from './core/mail.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { startEngine } from './core/durable.js';
import type { EngineOptions as Binding } from './core/durable.js';
import type { Identity } from './core/store.js';
import { Journal } from './sqlite/journal.js';
import { acquireWriter } from './sqlite/writer.js';
import { createHistoryReader } from './pi/history.js';
export type { Identity, Letter, StoredActor, Change } from './core/store.js';
export type EngineOptions = Binding & { database: string };
export function openEngine(options: EngineOptions) {
  return startEngine(
    options,
    createHistoryReader(),
    (scope, leaf, publish) => new Journal(options.database, scope, leaf, publish),
  );
}
const hash = (...parts: (string | null)[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
export function openBoundEngine(
  state: string,
  options: Omit<Binding, 'identity'> & {
    identity: Omit<Identity, 'branch'>;
    branch(): string | null;
  },
) {
  const { workspace, file, root } = options.identity;
  const release = acquireWriter(join(state, `${hash(workspace, file)}.writer`));
  try {
    const branch = options.branch();
    const engine = openEngine({
      ...options,
      identity: { workspace, file, root, branch },
      database: join(state, `${hash(workspace, root, file, branch)}.sqlite`),
    });
    let closing: Promise<void> | undefined;
    return { ...engine, branch, close: () => (closing ??= engine.close().then(release)) };
  } catch (error) {
    release();
    throw error;
  }
}
export type { Position } from './core/history.js';
export { agentTools, piDriver } from './pi/driver.js';
