import assert from 'node:assert/strict';
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { defineTool, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { Type } from 'typebox';
import { agentMessage, openEngine, piDriver, sessionId } from './legacy/index.js';
import type { Delivery } from './legacy/index.js';

const [, , dir, mode] = process.argv;
assert.ok(dir && mode);
const database = join(dir, 'state.db'),
  file = join(dir, 'root.jsonl');
const root = existsSync(file) ? SessionManager.open(file) : undefined;
// Root history is created by the parent test, using a real Pi manager.
assert.ok(root);
const rootId = sessionId(root.getSessionId());
const signal = (event: string) => {
  process.send?.(event);
};
function freeze(event: string) {
  signal(event);
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
}
const modelRuntime = await ModelRuntime.create({ modelsPath: join(dir, 'models.json') });
const model = modelRuntime.getModel('local', 'mock');
assert.ok(model);
const driver = piDriver({
  cwd: dir,
  agentDir: dir,
  sessionDir: dir,
  modelRuntime,
  model,
  configure: () => ({
    tools: [
      defineTool({
        name: 'count',
        label: 'Count',
        description: 'Increment the durable effect counter',
        parameters: Type.Object({}),
        execute() {
          appendFileSync(join(dir, 'effects'), '1\n');
          if (mode === 'effect') freeze(mode);
          return Promise.resolve({ content: [{ type: 'text', text: 'counted' }], details: {} });
        },
      }),
    ],
  }),
});
const pos = () => ({ workspace: dir, pi: rootId, file, leaf: root.getLeafId() });
const engine = openEngine({
  database,
  identity: { workspace: dir, root: rootId, file, branch: null },
  current: pos,
  async open(...params) {
    const i = await driver(...params);
    return {
      ...i,
      async submit(m) {
        if (mode === 'nojson') freeze(mode);
        await i.submit(m);
        if (mode === 'queued' && m.text === 'second') freeze(mode);
        if (mode === 'ordered-resume' && m.text === 'third') signal('all admitted');
      },
    };
  },
  receive(m: Delivery) {
    if (mode === 'root') freeze(mode);
    const mail = agentMessage(m);
    root.appendCustomMessageEntry('dokana', mail.content, true, mail.details);
    engine.rootObserved(m);
    engine.rootSettled();
    signal('received');
  },
  onError(err) {
    throw err;
  },
});
engine.subscribe((event) => {
  if (
    mode === 'commit' &&
    event.type === 'message' &&
    event.sessionId === rootId &&
    event.state === 'pending'
  )
    freeze(mode);
});
signal('ready');
process.on('message', (command: string) => {
  const run = async () => {
    if (command === 'start') {
      const id = engine.controls.spawn();
      const sent = engine.controls.send(id, 'first');
      if (mode === 'pending') freeze(mode);
      if (mode === 'order') {
        const tail = ['second', 'third'].map((text) => engine.controls.send(id, text));
        const close = engine.close();
        await Promise.all([sent, close, ...tail]);
        process.disconnect();
        return;
      }
      await sent;
      if (mode === 'queued') await engine.controls.send(id, 'second');
    } else if (command === 'inspect') {
      process.send?.(engine.snapshot());
    } else if (command === 'retry' || command === 'abandon') {
      const m = engine.snapshot().messages.find((x) => x.state === 'needs_review');
      assert.ok(m);
      engine.decide(m.id, command, 'operator verified the counter');
    } else if (command === 'close') {
      await engine.close();
      process.disconnect();
    }
  };
  void run().catch((err: unknown) => {
    console.error(err);
    process.exitCode = 1;
    process.disconnect();
  });
});
