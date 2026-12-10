import assert from 'node:assert/strict';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { test } from 'node:test';
import { AgentSession, ModelRuntime, SessionManager } from '@earendil-works/pi-coding-agent';
import { openEngine, piDriver, readDelivery, sessionId, type SessionId } from './legacy/index.js';

interface RequestBody {
  messages: { role: string; content: unknown }[];
  tools: { function: { name: string } }[];
}

await test(
  'J → A → B → A → J: tool-created child wakes disposed parent with its history',
  { timeout: 30000 },
  async (t) => {
    const dir = await mkdtemp(join(tmpdir(), 'pi-loop-'));
    const disposed = Promise.withResolvers<undefined>();
    const done = Promise.withResolvers<undefined>();
    const running = Promise.withResolvers<undefined>();
    const replies: string[] = [];
    const pids: number[] = [];
    const requests: RequestBody[] = [];
    let b: SessionId | undefined;
    let bCalls = 0;
    let originalSession = '';
    const dispose = t.mock.method(AgentSession.prototype, 'dispose');

    // Only the local model endpoint is scripted. The tool results and all user
    // messages below come from the real Pi loop, not the test harness.
    const server = createServer((req, res) => {
      async function respond() {
        const body = (await json(req)) as RequestBody;
        requests.push(body);
        assert.deepEqual(body.tools.map((x) => x.function.name).sort(), [
          'send_message',
          'spawn_agent',
          'stop_agent',
        ]);
        const users = body.messages
          .filter((x) => x.role === 'user')
          .map((x) => JSON.stringify(x.content));
        const tools = body.messages.filter((x) => x.role === 'tool');
        let text = '',
          name = '',
          args = {};
        if (users.at(-1)?.includes('stop-while-running')) {
          running.resolve(undefined);
          return; // Leave this HTTP request open until the real session is aborted.
        } else if (users[0]?.includes('B-task')) {
          bCalls++;
          await disposed.promise;
          if (users.length === 1) {
            assert.equal(
              engine.snapshot().messages.filter((m) => m.to === b && m.state === 'attempted')
                .length,
              2,
            );
            text = 'B-intermediate';
          } else {
            assert.equal(users.length, 3);
            assert.ok(users[1]?.includes('extra-1') && users[2]?.includes('extra-2'));
            text = 'B-answer';
          }
        } else if (users.length === 2) {
          assert.ok(
            b &&
              users[0]?.includes('A-task') &&
              users[1]?.includes('B-answer') &&
              users[1].includes(b),
          );
          assert.ok(body.messages.some((x) => x.role === 'assistant' && x.content === 'A-first'));
          if (tools.length === 3) {
            name = 'stop_agent';
            args = { target: b };
          } else text = 'A-second';
        } else if (tools.length === 0) {
          name = 'spawn_agent';
          args = { profile: 'B', message: 'B-task' };
        } else if (tools.length === 1) {
          const id = /[\da-f-]{36}/u.exec(JSON.stringify(tools[0]?.content))?.[0];
          assert.ok(id);
          b = sessionId(id);
          name = 'send_message';
          args = { target: b, content: 'extra-1' };
        } else if (tools.length === 2) {
          name = 'send_message';
          args = { target: b, content: 'extra-2' };
        } else {
          assert.ok(JSON.stringify(tools[1]).includes('Submitted'));
          text = 'A-first';
        }
        const delta = name
          ? {
              tool_calls: [
                {
                  index: 0,
                  id: `call-${name}`,
                  type: 'function',
                  function: { name, arguments: JSON.stringify(args) },
                },
              ],
            }
          : { content: text };
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        for (const [data, finish] of [
          [{ role: 'assistant', ...delta }, null],
          [{}, name ? 'tool_calls' : 'stop'],
        ]) {
          res.write(
            `data: ${JSON.stringify({ id: 'local', model: 'mock', choices: [{ index: 0, delta: data, finish_reason: finish }] })}\n\n`,
          );
        }
        res.end('data: [DONE]\n\n');
      }
      void respond().catch((error: unknown) => {
        res.destroy();
        done.reject(error);
      });
    });
    await new Promise<void>((resolve) => {
      server.listen(0, '127.0.0.1', resolve);
    });
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const modelsPath = join(dir, 'models.json');
    await writeFile(
      modelsPath,
      JSON.stringify({
        providers: {
          local: {
            baseUrl: `http://127.0.0.1:${String(address.port)}/v1`,
            api: 'openai-completions',
            apiKey: 'offline',
            models: [{ id: 'mock' }],
          },
        },
      }),
    );
    const modelRuntime = await ModelRuntime.create({ modelsPath });
    const model = modelRuntime.getModel('local', 'mock');
    assert.ok(model, modelRuntime.getError());
    const open = piDriver({
      cwd: dir,
      agentDir: dir,
      sessionDir: dir,
      modelRuntime,
      model,
      configure: () => ({
        policy: { spawnProfiles: ['B'], sendMessageTo: ['child'], stopChildren: true },
      }),
    });
    const file = join(dir, 'root.jsonl');
    const engine = openEngine({
      identity: { workspace: dir, file, root: sessionId('J'), branch: null },
      database: join(dir, 'state.sqlite'),
      current: () => ({ workspace: dir, file, pi: sessionId('J'), leaf: null }),
      receive({ from, text }) {
        assert.equal(from, a);
        replies.push(text);
        if (replies.length === 2) done.resolve(undefined);
      },
      async open(...params) {
        pids.push(process.pid);
        const instance = await open(...params);
        return {
          ...instance,
          async close() {
            await instance.close();
            if (params[0].id === a && !originalSession) {
              const session: unknown = dispose.mock.calls.at(-1)?.this;
              assert.ok(session instanceof AgentSession);
              assert.equal(session.sessionFile, instance.history);
              originalSession = session.sessionId;
              disposed.resolve(undefined);
            }
          },
        };
      },
      onError: done.reject,
    });
    t.after(async () => {
      await engine.close();
    });
    const root = engine.controls;
    const a: SessionId = root.spawn();
    await root.send(a, 'A-task');
    await done.promise;
    assert.deepEqual(replies, ['A-first', 'A-second']);
    assert.deepEqual(pids, [process.pid, process.pid, process.pid]);
    assert.equal(requests.length, 8);
    assert.equal(bCalls, 2);
    assert.ok(b);
    const { messages, sessions } = engine.snapshot();
    for (const id of [a, b]) {
      const inbox = messages.filter((m) => m.to === id);
      assert.ok(inbox.every((m) => m.state === 'done'));
      const path = sessions.find((s) => s.id === id)?.history;
      assert.ok(path);
      assert.deepEqual(
        SessionManager.open(path)
          .getBranch()
          .flatMap((e) => (e.type === 'custom_message' ? [readDelivery(e)?.id] : [])),
        inbox.map((m) => m.id),
      );
    }
    const path = sessions.find((s) => s.id === a)?.history;
    assert.ok(path && originalSession);
    assert.equal(SessionManager.open(path).getSessionId(), originalSession);
    assert.equal(sessions.find((s) => s.id === b)?.parent, a);
    await assert.rejects(root.send(b, 'forbidden'), /direct child/u);
    await assert.rejects(root.stop(b), /direct child/u);
    await root.send(a, 'stop-while-running');
    await running.promise;
    const closedBeforeStop = dispose.mock.callCount();
    await root.stop(a);
    assert.equal(dispose.mock.callCount(), closedBeforeStop + 1);
    assert.deepEqual(replies, ['A-first', 'A-second']);
    await assert.rejects(root.send(a, 'late'), /direct child/u);
  },
);
