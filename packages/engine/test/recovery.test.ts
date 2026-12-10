import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Letter } from './legacy/index.js';
import { readDelivery } from './legacy/index.js';
import { SessionManager } from '@earendil-works/pi-coding-agent';
import { localModel } from './model.js';

function worker(dir: string, mode: string) {
  const child = fork(new URL('./recovery-child.js', import.meta.url), [dir, mode], {
    execArgv: [],
  });
  const messages: unknown[] = [];
  let listener: ((v: unknown) => void) | undefined;
  const exit = new Promise<string | number | null>((ok) => {
    child.once('exit', (code, sig) => {
      ok(sig ?? code);
    });
  });
  child.on('message', (v: unknown) => {
    if (listener) {
      const cb = listener;
      listener = undefined;
      cb(v);
    } else messages.push(v);
  });
  const next = () =>
    messages.length
      ? Promise.resolve(messages.shift())
      : Promise.race([
          new Promise<unknown>((ok) => {
            listener = ok;
          }),
          exit.then((code) => {
            throw new Error(`Unexpected worker exit: ${String(code)}`);
          }),
        ]);
  return {
    child,
    exit,
    next,
    async expect(value: string) {
      assert.equal(await next(), value);
    },
    async inspect() {
      child.send('inspect');
      return ((await next()) as { messages: Letter[] }).messages;
    },
  };
}

for (const mode of ['clean', 'order', 'pending', 'nojson', 'queued', 'effect', 'commit', 'root']) {
  await test(`process recovery: ${mode === 'order' ? 'pending order after normal close' : mode === 'clean' ? 'normal close' : `SIGKILL at ${mode}`}`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'recovery-')),
      file = join(dir, 'root.jsonl');
    writeFileSync(file, '');
    SessionManager.open(file, dir, dir);
    const count = () =>
      existsSync(join(dir, 'effects'))
        ? readFileSync(join(dir, 'effects'), 'utf8').trim().split('\n').length
        : 0;
    const wait = Promise.withResolvers<undefined>();
    const server = await localModel(
      dir,
      async (p) => {
        if (mode === 'queued' || mode === 'order') await wait.promise;
        return p.messages.at(-1)?.role === 'tool' ? 'finished' : { name: 'count', args: {} };
      },
      (err) => {
        throw err;
      },
    );
    t.after(() => {
      wait.resolve(undefined);
      server.close();
    });
    const first = worker(dir, mode);
    t.after(() => {
      first.child.kill('SIGKILL');
    });
    await first.expect('ready');
    using contender = new DatabaseSync(join(dir, 'state.db'));
    assert.throws(() => {
      contender.exec('BEGIN EXCLUSIVE');
    }, /locked/u);
    first.child.send('start');
    if (mode === 'order') assert.equal(await first.exit, 0);
    else if (mode === 'clean') {
      await first.expect('received');
      first.child.send('close');
      assert.equal(await first.exit, 0);
    } else {
      await first.expect(mode);
      first.child.kill('SIGKILL');
      assert.equal(await first.exit, 'SIGKILL');
    }
    if (mode !== 'order') wait.resolve(undefined);
    const second = worker(dir, mode === 'order' ? 'ordered-resume' : 'resume');
    t.after(() => {
      second.child.kill('SIGKILL');
    });
    await second.expect('ready');
    if (mode === 'pending' || mode === 'commit') await second.expect('received');
    if (mode === 'order') {
      await second.expect('all admitted');
      wait.resolve(undefined);
      await second.expect('received');
    }
    const rows = await second.inspect();
    if (mode === 'order') {
      assert.deepEqual(
        rows.map((x) => x.state),
        ['done', 'done', 'done', 'done'],
      );
      const [initial] = rows;
      assert.ok(initial?.attemptFile);
      const users = SessionManager.open(initial.attemptFile)
        .getBranch()
        .flatMap((e) => (e.type === 'custom_message' ? [readDelivery(e)] : []));
      assert.deepEqual(
        users.map((m) => m?.id),
        rows.slice(0, 3).map((m) => m.id),
      );
      assert.deepEqual(
        users.map((m) => m?.text),
        ['first', 'second', 'third'],
      );
      assert.deepEqual(
        rows.slice(0, 3).map((m) => m.resultId),
        Array<string | undefined>(3).fill(rows[3]?.id),
      );
    } else if (['pending', 'clean', 'commit'].includes(mode)) {
      assert.deepEqual(
        rows.map((m) => [m.kind, m.state]),
        [
          ['send', 'done'],
          ['result', 'done'],
        ],
      );
      assert.equal(count(), 1);
      assert.equal(rows[1]?.trigger, rows[0]?.id);
    } else if (mode === 'root') {
      assert.deepEqual(
        rows.map((m) => m.state),
        ['done', 'needs_review'],
      );
      assert.equal(count(), 1);
      second.child.send('abandon');
      assert.equal((await second.inspect())[1]?.state, 'abandoned');
    } else {
      assert.ok(rows.every((m) => m.state === 'needs_review'));
      assert.equal(rows.length, mode === 'queued' ? 2 : 1);
      assert.equal(count(), mode === 'effect' ? 1 : 0);
      assert.match(rows[0]?.reason ?? '', mode === 'effect' ? /written to context/u : /no JSONL/u);
      if (mode === 'effect' || mode === 'nojson') {
        second.child.send('retry');
        await second.expect('received');
        const after = await second.inspect();
        assert.equal(after[0]?.state, 'abandoned');
        assert.equal(after[1]?.retryOf, rows[0]?.id);
        assert.notEqual(after[1]?.id, rows[0]?.id);
        assert.equal(count(), mode === 'effect' ? 2 : 1);
      }
    }
    second.child.send('close');
    assert.equal(await second.exit, 0);
  });
}
