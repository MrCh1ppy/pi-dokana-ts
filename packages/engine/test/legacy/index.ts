// Historical synchronous engine. Tests only; this is not the product entry point.
export * from '../../dist/core/engine.js';
export { agentMessage, readDelivery } from '../../dist/core/mail.js';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { startEngine } from './durable.js';
import type { EngineOptions as Binding } from './durable.js';
import type { Identity } from '../../dist/core/store.js';
import { Journal } from '../../dist/sqlite/journal.js';
import { acquireWriter } from '../../dist/sqlite/writer.js';
import { createHistoryReader } from '../../dist/pi/history.js';
export type { Identity, Letter, StoredActor, Change } from '../../dist/core/store.js';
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
export type { Position } from '../../dist/core/history.js';
export { piDriver } from './pi-driver.js';
