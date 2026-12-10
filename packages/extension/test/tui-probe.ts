import { appendFileSync } from 'node:fs';
import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/** Installed only by the PTY harness. No message creation or forwarding. */
export default function probe(pi: ExtensionAPI) {
  const pipe = process.env['DOKANA_TEST_EVENTS'];
  const original = process.env['DOKANA_TEST_ROOT'];
  if (!pipe || !original) throw new Error('Not a test host');
  pi.events.on('dokana:event', (data: unknown) => {
    if (data && typeof data === 'object' && 'type' in data && data.type === 'bound') {
      appendFileSync(pipe, JSON.stringify(data) + '\n');
    }
  });
  pi.registerCommand('fixture-nav', {
    description: 'Exercise native host navigation',
    async handler(op, ctx) {
      await ctx.waitForIdle();
      if (op === 'new') await ctx.newSession();
      else if (op === 'reload') await ctx.reload();
      else if (op === 'switch') await ctx.switchSession(original);
      else {
        const input = ctx.sessionManager
          .getBranch()
          .find((e) => e.type === 'message' && e.message.role === 'user');
        if (!input) throw new Error('No user turn');
        if (op === 'fork') await ctx.fork(input.id, { position: 'at' });
        else if (op === 'tree') {
          const turn = ctx.sessionManager
            .getBranch()
            .find(
              (e) =>
                e.type === 'message' &&
                e.message.role === 'assistant' &&
                e.message.stopReason === 'stop',
            );
          if (!turn) throw new Error('No completed assistant turn');
          await ctx.navigateTree(turn.id, { summarize: false });
        }
      }
    },
  });
}
