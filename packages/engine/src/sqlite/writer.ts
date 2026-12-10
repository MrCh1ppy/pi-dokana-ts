import { DatabaseSync } from 'node:sqlite';
export function acquireWriter(path: string) {
  const writer = new DatabaseSync(path);
  try {
    writer.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    writer.close();
    throw error;
  }
  let closed = false;
  const close = () => {
    if (closed) return;
    writer.close();
    closed = true;
    process.off('exit', close);
  };
  process.once('exit', close);
  return close;
}
