import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { MessageChannel, Worker } from 'node:worker_threads';
import { RpcError, RpcPeer, type RpcOutcome } from '../dist/core/rpc.js';

const epoch = 'rpc-test';

function channel(t: TestContext): MessageChannel {
  const ports = new MessageChannel();
  t.after(() => {
    ports.port1.close();
    ports.port2.close();
  });
  return ports;
}

function isRpcError(code: string, outcome: RpcOutcome): (error: unknown) => boolean {
  return (error) => error instanceof RpcError && error.code === code && error.outcome === outcome;
}

function deferred<T>() {
  return Promise.withResolvers<T>();
}

void test('duplex requests and events share an endpoint; invokes start in the message dispatch turn', async (t) => {
  const { port1, port2 } = channel(t);
  const authorized = deferred<boolean>();
  const leftEvents: unknown[] = [];
  const rightEvents: unknown[] = [];
  const left = new RpcPeer(port1, epoch, {
    request: (op, arg) => ({ op, arg }),
    event: (_op, arg) => void leftEvents.push(arg),
  });
  let started = false;
  const right: RpcPeer = new RpcPeer(port2, epoch, {
    request: async (op, arg) => {
      started = true;
      const callback = await right.call('callback', arg);
      return { op, callback };
    },
    event: (_op, arg) => void rightEvents.push(arg),
  });
  t.after(() => {
    left.close();
    right.close();
  });
  port2.once('message', () => {
    authorized.resolve(started);
  });
  const result = left.call('invoke', 'grant');
  left.emit('phase', 1);
  left.emit('phase', 2);
  right.emit('status', 'ready');
  assert.equal(await authorized.promise, true);
  assert.deepEqual(await result, { op: 'invoke', callback: { op: 'callback', arg: 'grant' } });
  assert.deepEqual(leftEvents, ['ready']);
  assert.deepEqual(rightEvents, [1, 2]);
});

void test('out-of-order replies correlate by ID, and concurrency rejection never dispatches the request', async (t) => {
  const { port1, port2 } = channel(t);
  const first = deferred<string>();
  const second = deferred<string>();
  const invoked: string[] = [];
  const left = new RpcPeer(port1, epoch, {}, { maxPending: 3 });
  const right = new RpcPeer(
    port2,
    epoch,
    {
      request: (op) => {
        invoked.push(op);
        if (op === 'first') return first.promise;
        if (op === 'second') return second.promise;
        return op;
      },
    },
    { maxIncoming: 2 },
  );
  t.after(() => {
    left.close();
    right.close();
  });
  const slow = left.call('first', undefined);
  // Both slow requests occupy incoming slots. The third is sent but rejected before dispatch.
  const secondSlow = left.call('second', undefined);
  const overloaded = assert.rejects(
    left.call('incoming-overload', null),
    isRpcError('BACKPRESSURE', 'not-applied'),
  );
  await assert.rejects(
    left.call('outgoing-overload', null),
    isRpcError('BACKPRESSURE', 'not-applied'),
  );
  await overloaded;
  assert.deepEqual(invoked, ['first', 'second']);
  second.resolve('second done');
  assert.equal(await secondSlow, 'second done');
  assert.equal(await left.call('fast', null), 'fast');
  first.resolve('first done');
  assert.equal(await slow, 'first done');
  assert.equal(await left.call('fast', null), 'fast');
});

void test('remote errors preserve explicit rollback only; a local clone failure does not consume the peer', async (t) => {
  const { port1, port2 } = channel(t);
  const faults: Error[] = [];
  const left = new RpcPeer(port1, epoch, { fault: (err) => void faults.push(err) });
  let committed = false;
  const right = new RpcPeer(port2, epoch, {
    request: (op) => {
      if (op === 'admit') throw new RpcError('denied', 'not-applied', 'BUSINESS');
      if (op === 'mutate') {
        committed = true;
        throw new Error('error after write');
      }
      assert.equal(op, 'read');
      return committed;
    },
  });
  t.after(() => {
    left.close();
    right.close();
  });
  await assert.rejects(left.call('admit', undefined), isRpcError('BUSINESS', 'not-applied'));
  await assert.rejects(left.call('mutate', undefined), isRpcError('REMOTE', 'unknown'));
  await assert.rejects(
    left.call('bad-arg', () => 0),
    isRpcError('POST', 'not-applied'),
  );
  assert.equal(await left.call('read', undefined), true);
  assert.deepEqual(faults, []);
});

void test('an uncloneable reply or event closes the epoch without hiding an uncertain write', async (t) => {
  for (const mode of ['reply', 'event']) {
    await t.test(mode, async (t) => {
      const { port1, port2 } = channel(t);
      const accepted = deferred<undefined>();
      const faults: Error[] = [];
      const left = new RpcPeer(port1, epoch, { fault: (err) => void faults.push(err) });
      const right = new RpcPeer(port2, epoch, {
        request: () => {
          accepted.resolve(undefined);
          return mode === 'reply' ? () => 'bad reply' : deferred().promise;
        },
        fault: (err) => void faults.push(err),
      });
      t.after(() => {
        left.close();
        right.close();
      });
      const pending = assert.rejects(left.call('write', null), isRpcError('TRANSPORT', 'unknown'));
      await accepted.promise;
      if (mode === 'event') {
        assert.throws(
          () => {
            right.emit('committed', () => 0);
          },
          isRpcError('POST', 'not-applied'),
        );
      }
      await pending;
      assert.equal(faults.length, 2);
      assert.throws(
        () => {
          right.emit('late', null);
        },
        isRpcError('CLOSED', 'not-applied'),
      );
    });
  }
});

void test('bad version, epoch, request ID, or event sequence fail closed', async (t) => {
  const event = { version: 1, epoch, type: 'event', sequence: 1, op: 'state', arg: null };
  const request = { version: 1, epoch, type: 'request', id: 1, op: 'write', arg: null };
  for (const [name, badMessage] of Object.entries({
    version: { ...event, version: 999 },
    epoch: { ...event, epoch: 'stale' },
    'unexpected response ID': { version: 1, epoch, type: 'result', id: 99, value: null },
    'replayed request ID': request,
    'event gap': { ...event, sequence: 3 },
    'replayed event': event,
  })) {
    await t.test(name, async (t) => {
      const { port1, port2 } = channel(t);
      let invoked = 0;
      let events = 0;
      const faults: Error[] = [];
      const peer = new RpcPeer(port1, epoch, {
        request: () => invoked++,
        event: () => events++,
        fault: (err) => void faults.push(err),
      });
      t.after(() => {
        peer.close();
      });
      const pending = assert.rejects(peer.call('write', null), isRpcError('PROTOCOL', 'unknown'));
      port2.postMessage(event);
      port2.postMessage(request);
      port2.postMessage(badMessage);
      port2.postMessage({ ...request, id: 2 });
      await pending;
      assert.equal(events, 1);
      assert.equal(invoked, 1);
      assert.equal(faults.length, 1);
      await assert.rejects(peer.call('closed', null), isRpcError('CLOSED', 'not-applied'));
    });
  }
});

void test('pending requests end on physical close, deserialization error, or timeout', async (t) => {
  for (const mode of ['close', 'messageerror', 'timeout']) {
    await t.test(mode, async (t) => {
      const { port1, port2 } = channel(t);
      const peer = new RpcPeer(port1, epoch, {}, { timeoutMs: mode === 'timeout' ? 40 : 2_000 });
      t.after(() => {
        peer.close();
      });
      const rejected = ['first', 'second'].map((op) =>
        assert.rejects(
          peer.call(op, null),
          isRpcError(mode === 'timeout' ? 'TIMEOUT' : 'TRANSPORT', 'unknown'),
        ),
      );
      if (mode === 'close') port2.close();
      // Trigger the deserialization signal on a real endpoint; no portable invalid-clone frame API.
      if (mode === 'messageerror') port1.emit('messageerror', new Error('cannot decode'));
      await Promise.all(rejected);
      await assert.rejects(peer.call('closed', null), isRpcError('CLOSED', 'not-applied'));
    });
  }
});

void test('real Worker exit and errors end pending; peer.close leaves Worker life cycle to caller', async (t) => {
  for (const mode of ['exit', 'error', 'local close']) {
    await t.test(mode, async (t) => {
      const worker = new Worker(
        `const { parentPort } = require('node:worker_threads');
         parentPort.on('message', ({ op }) => {
           if (op === 'exit') process.exit(7);
           if (op === 'error') throw new Error('worker crashed');
           if (op === 'ping') parentPort.postMessage('alive');
         });`,
        { eval: true },
      );
      t.after(async () => void (await worker.terminate()));
      const faults: Error[] = [];
      const peer = new RpcPeer(worker, epoch, { fault: (err) => void faults.push(err) });
      t.after(() => {
        peer.close();
      });
      if (mode === 'local close') {
        const pending = assert.rejects(peer.call('hang', null), isRpcError('CLOSED', 'unknown'));
        peer.close();
        await pending;
        const alive = once(worker, 'message');
        worker.postMessage({ op: 'ping' });
        assert.deepEqual(await alive, ['alive']);
        assert.deepEqual(faults, []);
        return;
      }
      await assert.rejects(peer.call(mode, null), isRpcError('TRANSPORT', 'unknown'));
      assert.equal(faults.length, 1);
    });
  }
});
