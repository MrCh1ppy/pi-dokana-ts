import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { messageId, sessionId } from '@dokana/engine';
import type { Dokana, DokanaEvent, DokanaInspection, Letter, StoredActor } from '@dokana/engine';
import { runLineShell } from '../dist/line-shell.js';

const root = sessionId('root-id');
const child = sessionId('child-id');
const mailId = messageId('review-id');
const baseActor = { pi: null, cursor: null, createdDuring: null, stopped: false };
const sessions: StoredActor[] = [
  { ...baseActor, id: root, parent: null },
  { ...baseActor, id: child, parent: root, profile: 'explorer' },
];
const mail: Letter = {
  id: mailId,
  seq: 1,
  from: root,
  to: child,
  text: 'review this letter',
  kind: 'send',
  state: 'needs_review',
  trigger: null,
  retryOf: null,
  anchor: null,
  reason: 'uncertain action',
  acceptedLeaf: null,
  attemptFile: null,
  attemptPi: null,
  resultId: null,
};
const snapshot: DokanaInspection = {
  engineEpoch: 'epoch',
  sequence: 4,
  sessions,
  messages: [mail],
  busy: [],
  runs: [{ sessionId: child, generation: 7, runId: 'initial-run', text: 'initial tail' }],
};

type Untagged<T> = T extends DokanaEvent ? Omit<T, 'sequence' | 'engineEpoch'> : never;
type Change = Untagged<DokanaEvent>;

function fixture(overrides: Partial<Dokana> = {}) {
  let subscribed: ((event: DokanaEvent) => void) | undefined;
  const detach = test.mock.fn(() => {
    subscribed = undefined;
  });
  const engine: Dokana = {
    root,
    branch: null,
    inspect: () => Promise.resolve(snapshot),
    prompt: () => Promise.resolve(),
    interrupt: () => Promise.resolve(),
    decide: () => Promise.resolve(undefined),
    close: () => Promise.resolve(),
    subscribe(fn) {
      subscribed = fn;
      return detach;
    },
    ...overrides,
  };
  const input = new PassThrough();
  let output = '';
  let errors = '';
  const pending = new Map<string, () => void>();
  const status = runLineShell(engine, 'jester', {
    input,
    write(text) {
      output += text;
      for (const [token, resolve] of pending)
        if (output.includes(token)) {
          pending.delete(token);
          resolve();
        }
    },
    error(text) {
      errors += text;
    },
  });
  return {
    status,
    detach,
    output: () => output,
    errors: () => errors,
    done(token: string) {
      if (output.includes(token)) return Promise.resolve();
      return new Promise<void>((resolve) => {
        pending.set(token, resolve);
      });
    },
    enter(inputText: string) {
      input.write(`${inputText}\n`);
    },
    emit(sequence: number, event: Change, engineEpoch = snapshot.engineEpoch) {
      subscribed?.({ sequence, engineEpoch, ...event });
    },
  };
}

await test(
  'subscribe before inspect, use its watermark, and switch the viewed stream without changing the binding',
  { timeout: 5_000 },
  async () => {
    const initial = Promise.withResolvers<DokanaInspection>();
    const inspect = test.mock.fn(() => initial.promise);
    const f = fixture({ inspect });
    f.emit(4, { type: 'text', sessionId: child, generation: 7, text: 'duplicate' });
    f.emit(5, { type: 'text', sessionId: child, generation: 7, text: ' + buffered' });
    initial.resolve(snapshot);
    await f.done('[selected] root-id');
    f.emit(6, { type: 'text', sessionId: child, generation: 7, text: ' + live' });
    f.emit(7, { type: 'text', sessionId: child, generation: 7, text: 'foreign' }, 'other');
    assert.doesNotMatch(f.output(), /initial tail|buffered|\+ live/u);
    f.enter('/select child-id');
    await f.done('initial tail + buffered + live');
    assert.doesNotMatch(f.output(), /duplicate|foreign/u);
    f.emit(7, {
      type: 'tool_start',
      sessionId: root,
      generation: 1,
      name: 'hidden-tool',
      callId: 'r',
    });
    f.emit(8, { type: 'tool_start', sessionId: child, generation: 7, name: 'read', callId: 'c' });
    f.emit(9, { type: 'run_end', sessionId: child, generation: 7, outcome: 'success' });
    f.emit(10, { type: 'text', sessionId: child, generation: 6, text: 'stale-run' });
    assert.match(f.output(), /\[tool_start\] child-id read c/u);
    assert.match(f.output(), /\[run-end child-id #7\] success/u);
    assert.doesNotMatch(f.output(), /hidden-tool|stale-run/u);
    f.emit(11, { type: 'run_start', sessionId: child, generation: 7 });
    f.emit(12, { type: 'text', sessionId: child, generation: 7, text: 'second turn' });
    f.emit(13, { type: 'run_end', sessionId: child, generation: 7, outcome: 'success' });
    assert.match(f.output(), /second turn/u);
    assert.equal(f.output().split('[run-end child-id #7] success').length - 1, 2);
    assert.equal(inspect.mock.callCount(), 1);
    f.enter('/quit');
    assert.equal(await f.status, 0);
    assert.equal(f.detach.mock.callCount(), 1);
  },
);

await test(
  'show the same failed-run reason live, on selection, and in /inspect',
  { timeout: 5_000 },
  async () => {
    const reason = 'Model turn failed';
    let view = snapshot;
    const f = fixture({ inspect: () => Promise.resolve(view) });
    await f.done('[selected] root-id');
    f.enter('/select child-id');
    await f.done('[selected] child-id');
    f.emit(5, { type: 'run_end', sessionId: child, generation: 7, outcome: 'failed', reason });
    const line = `[run-end child-id #7] failed: ${reason}`;
    assert.equal(f.output().split(line).length - 1, 1);
    view = {
      ...snapshot,
      runs: snapshot.runs.map((run) => ({ ...run, outcome: 'failed', reason })),
    };
    f.enter('/select child-id\n/inspect');
    await f.done('[inspect-end]');
    assert.equal(f.output().split(line).length - 1, 3);
    f.enter('/quit');
    assert.equal(await f.status, 0);
  },
);

await test(
  'route input and interruption through the selected ID without blocking on model work',
  { timeout: 5_000 },
  async () => {
    const pendingPrompt = Promise.withResolvers<undefined>();
    const prompt = test.mock.fn((_id, _text) => pendingPrompt.promise);
    const interrupt = test.mock.fn(() => Promise.resolve());
    const decide = test.mock.fn(() => Promise.resolve(messageId('replacement')));
    const close = test.mock.fn(() => Promise.resolve());
    const f = fixture({ prompt, interrupt, decide, close });
    await f.done('[ready]');
    f.enter(
      '/select child-id\nactual child input\n/interrupt\n/retry review-id confirmed safe\n/inspect',
    );
    await f.done('[inspect-end]');
    assert.deepEqual(prompt.mock.calls[0]?.arguments, [child, 'actual child input']);
    assert.deepEqual(interrupt.mock.calls[0]?.arguments, [child]);
    assert.deepEqual(decide.mock.calls[0]?.arguments, [mailId, 'retry', 'confirmed safe']);
    assert.match(f.output(), /\[retry\] review-id -> replacement/u);
    assert.match(f.output(), /\[mail\] review-id state=needs_review/u);
    f.enter('/select root');
    f.enter('/quit');
    assert.equal(await f.status, 0);
    assert.equal(close.mock.callCount(), 1);
    pendingPrompt.resolve(undefined);
  },
);

await test(
  'session faults stay visible, engine faults and unsafe disposal exit nonzero',
  { timeout: 5_000 },
  async () => {
    const f = fixture({ close: () => Promise.reject(new Error('writer could not be released')) });
    await f.done('[ready]');
    f.emit(5, { type: 'session_fault', sessionId: child, generation: 7, message: 'child failed' });
    f.enter('/inspect');
    await f.done('[inspect-end]');
    assert.match(f.output(), /\[session-fault\] child-id child failed/u);
    f.emit(6, { type: 'fault', message: 'engine failed' });
    assert.equal(await f.status, 1);
    assert.match(f.errors(), /\[fault\] engine failed/u);
    assert.match(f.errors(), /\[close-error\] writer could not be released/u);
    assert.equal(f.detach.mock.callCount(), 1);
  },
);
