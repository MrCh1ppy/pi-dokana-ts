import { createServer } from 'node:http';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { json } from 'node:stream/consumers';
import { ModelRuntime } from '@earendil-works/pi-coding-agent';

export interface Payload {
  model: string;
  messages: { role: string; content: unknown }[];
  tools: { function: { name: string } }[];
}
export type Answer =
  | string
  | { name: string; args: Record<string, unknown> }
  | { truncated: string }
  | { modelNotFound: true };
export async function localModel(
  dir: string,
  answer: (p: Payload) => Answer | Promise<Answer>,
  fail: (e: unknown) => void,
) {
  let call = 0;
  const server = createServer((req, res) => {
    async function run() {
      const p = (await json(req)) as Payload;
      const out = await answer(p);
      if (typeof out !== 'string' && 'modelNotFound' in out) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({ error: { code: 'model_not_found', message: 'Test model not found' } }),
        );
        return;
      }
      const delta =
        typeof out === 'string'
          ? { content: out }
          : 'truncated' in out
            ? { content: out.truncated }
            : {
                tool_calls: [
                  {
                    index: 0,
                    id: `tool-${String(++call)}`,
                    type: 'function',
                    function: { name: out.name, arguments: JSON.stringify(out.args) },
                  },
                ],
              };
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      for (const [data, reason] of [
        [{ role: 'assistant', ...delta }, null],
        [{}, typeof out === 'string' ? 'stop' : 'truncated' in out ? 'length' : 'tool_calls'],
      ]) {
        res.write(
          `data: ${JSON.stringify({ id: 'test', model: p.model, choices: [{ index: 0, delta: data, finish_reason: reason }] })}\n\n`,
        );
      }
      res.end('data: [DONE]\n\n');
    }
    void run().catch((err: unknown) => {
      res.destroy();
      fail(err);
    });
  });
  await new Promise<void>((ok) => {
    server.listen(0, '127.0.0.1', ok);
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('No loopback port');
  const modelsPath = join(dir, 'models.json');
  await writeFile(
    modelsPath,
    JSON.stringify({
      providers: {
        local: {
          baseUrl: `http://127.0.0.1:${String(addr.port)}/v1`,
          api: 'openai-completions',
          apiKey: 'offline',
          models: [{ id: 'mock' }],
        },
      },
    }),
  );
  const modelRuntime = await ModelRuntime.create({ modelsPath });
  const model = modelRuntime.getModel('local', 'mock');
  if (!model) throw new Error('Missing test model');
  return {
    modelRuntime,
    model,
    close() {
      server.closeAllConnections();
      server.close();
    },
  };
}
