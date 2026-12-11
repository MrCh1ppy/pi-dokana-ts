import assert from 'node:assert/strict';
import { parentPort, workerData } from 'node:worker_threads';
import { localModel } from '../model.js';
import { gateState, state, type Gate } from './worker-gate.js';

const parent = parentPort;
assert.ok(parent);
const { dir, root, gate, control } = workerData as {
  dir: string;
  root: string;
  gate: Gate;
  control: Int32Array<SharedArrayBuffer>;
};
const turns = [0, 0, 0];

async function hold(index: number) {
  Atomics.store(control, index, 1);
  if (index === 1 && gate.kind === 'root-append') {
    // This release must not depend on a callback executing on the blocked main thread.
    while (state(gate) < gateState.entered) {
      const current = state(gate);
      if (current < gateState.entered) await Atomics.waitAsync(gate.words, 0, current).value;
    }
  } else {
    await Atomics.waitAsync(control, index + 3, 0).value;
  }
}

await localModel(
  dir,
  async (payload) => {
    const system = JSON.stringify(payload.messages[0]);
    const role = /fixture-role:([ABC])/u.exec(system)?.[1];
    assert.ok(role);
    const index = 'ABC'.indexOf(role);
    const turn = (turns[index] ?? 0) + 1;
    turns[index] = turn;
    if (index === 0) {
      const secondChild = gate.kind === 'storage-commit' || gate.kind === 'runtime-append';
      const profile = turn === 1 ? 'B' : turn === 2 && secondChild ? 'C' : undefined;
      if (profile) return { name: 'spawn_agent', args: { profile, message: `begin ${profile}` } };
      await hold(index);
      return 'A progress 尾🙂';
    }
    // Give the SDK a subsequent event at which to prove the persisted incoming mail.
    if (turn === 1) return { name: 'ls', args: { path: dir } };
    if (turn === 2) {
      await hold(index);
      if (index === 1 && (gate.kind === 'storage-commit' || gate.kind === 'storage-read'))
        return { name: 'send_message', args: { target: root, content: 'B confirmed prefix mail' } };
    }
    // No successful result delivery to root (that would require a root position RPC).
    return { truncated: `${role} progress` };
  },
  (error) => {
    parent.postMessage({ error: String(error) });
  },
);
parent.postMessage({ ready: true });
