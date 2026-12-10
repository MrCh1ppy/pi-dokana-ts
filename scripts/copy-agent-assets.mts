import { cpSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const source = fileURLToPath(new URL('../agents/', import.meta.url));
const destination = fileURLToPath(new URL('../packages/extension/dist/agents/', import.meta.url));

// Replace, rather than merge, the bundle so incremental builds drop retired assets.
rmSync(destination, { recursive: true, force: true });
cpSync(source, destination, { recursive: true });
