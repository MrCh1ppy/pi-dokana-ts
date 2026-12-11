import { randomUUID } from 'node:crypto';
import { messageId, type DokanaEvent, type DokanaInspection } from '@dokana/engine';
import { startDokanaHost, type DokanaHost, type DokanaHostOptions } from '@dokana/engine/host';
import {
  HOSTED_INTERACTIVE_API_VERSION,
  InteractiveMode,
  type HostedInteractiveAction,
  type InteractiveModeOptions,
} from '@earendil-works/pi-coding-agent';

const commands = ['status', 'inspect', 'review', 'retry', 'abandon', 'interrupt', 'help'] as const;
const help = [
  '/status — summarize the current binding',
  '/inspect — list sessions and durable deliveries',
  '/review [ID] — show deliveries that need review',
  '/retry ID REASON — retry a reviewed delivery',
  '/abandon ID REASON — abandon a reviewed delivery',
  '/steer TEXT — steer the currently observed root run only',
  '/abort or Esc — interrupt the root run',
  '/quit or empty Ctrl+D — close Dokana',
].join('\n');
type ViewOptions = Pick<InteractiveModeOptions, 'terminal' | 'tuiMode'>;
type FeedbackLevel = Parameters<InteractiveMode['showHostedFeedback']>[1];

export function checkHostedPi(): void {
  if ((HOSTED_INTERACTIVE_API_VERSION as unknown) !== 1)
    throw new Error('pi-dokana requires the hosted Pi patch (API v1)');
}

function letter(mail: DokanaInspection['messages'][number]): string {
  return `[mail] ${mail.id} ${mail.state} ${mail.kind} from=${mail.from} to=${mail.to} reason=${JSON.stringify(mail.reason)} text=${JSON.stringify(mail.text)}`;
}

// The fixed Pi view renders the real transcript, thinking, tools and delivered custom messages.
// Manager events are for admission identity and control-plane notices, never replayed as prompts.
export async function runNativeUI(
  options: DokanaHostOptions,
  viewOptions: ViewOptions = {},
  start = startDokanaHost,
): Promise<number> {
  checkHostedPi();
  let host: DokanaHost | undefined;
  let view: InteractiveMode | undefined;
  let detachPi: (() => void) | undefined;
  let root: Awaited<DokanaHost['ready']>['root'] | undefined;
  let epoch: string | undefined;
  let lastSequence = 0;
  let run: { runId: string; generation: number } | undefined;
  let nativeError: 'error' | 'length' | undefined;
  const lifecycle = { closeRequested: false, gated: false };
  let terminalProblem: Error | undefined;
  const stopping = Promise.withResolvers<undefined>();
  const reviewNotices = new Set<string>();

  function feedback(text: string, level?: FeedbackLevel) {
    if (!lifecycle.gated) view?.showHostedFeedback(text, level);
  }
  function gate() {
    lifecycle.gated = true;
    view?.setHostedReady(false);
  }
  function requestClose() {
    if (lifecycle.closeRequested) return;
    lifecycle.closeRequested = true;
    gate();
    stopping.resolve(undefined);
  }
  function terminalLoss(error: Error) {
    terminalProblem ??= error;
    requestClose();
  }
  function needsReview(id: string) {
    if (reviewNotices.has(id)) return;
    reviewNotices.add(id);
    feedback(`[needs-review] ${id}; use /review ${id}`, 'warning');
  }
  function onEvent(event: DokanaEvent) {
    if (lifecycle.gated || event.engineEpoch !== epoch || event.sequence <= lastSequence) return;
    lastSequence = event.sequence;
    switch (event.type) {
      case 'run_start':
        if (event.sessionId === root && event.runId)
          run = { runId: event.runId, generation: event.generation };
        break;
      case 'run_end': {
        const isRoot = event.sessionId === root;
        if (isRoot && run?.runId === event.runId) run = undefined;
        const shownByPi =
          isRoot &&
          ((nativeError === 'error' && event.reason === 'Model turn failed') ||
            (nativeError === 'length' && event.reason === 'Model stopped: length'));
        if (isRoot) nativeError = undefined;
        if (event.outcome === 'failed' && !shownByPi)
          feedback(`[run-end ${event.sessionId}] failed: ${event.reason ?? 'Run failed'}`, 'error');
        break;
      }
      case 'message':
        if (event.state === 'needs_review') needsReview(event.messageId);
        break;
      case 'session_fault':
        if (!event.runId) feedback(`[session-fault] ${event.sessionId}: ${event.message}`, 'error');
        break;
    }
  }

  async function onAction(action: HostedInteractiveAction): Promise<void> {
    if (lifecycle.gated || !host || !root) return;
    if (action.type === 'quit') {
      requestClose();
      return;
    }
    const { client } = host;
    if (action.type === 'abort') return client.interrupt(root);
    if (action.type === 'text' || action.type === 'steer') {
      const request = { sessionId: root, text: action.text, requestId: randomUUID() };
      if (action.type === 'text') await client.submit({ ...request, mode: 'prompt' });
      else {
        // Capture the target before awaiting anything. Never retry as a new prompt.
        if (!run) throw new Error('No matching run available to steer');
        await client.submit({
          ...request,
          mode: 'steer',
          expectedRunId: run.runId,
          expectedGeneration: run.generation,
        });
      }
      return;
    }
    const { name, args } = action;
    if (name === 'retry' || name === 'abandon') {
      const [, id, reason] = /^(\S+)\s+([\s\S]+)$/u.exec(args) ?? [];
      if (!id || !reason?.trim()) throw new Error(`Usage: /${name} ID REASON`);
      const replacement = await client.decide(messageId(id), name, reason);
      feedback(`[${name}] ${id}${replacement ? ` -> ${replacement}` : ''}`);
      return;
    }
    if (name === 'review' ? /\s/u.test(args) : !!args)
      throw new Error(`Usage: /${name}${name === 'review' ? ' [ID]' : ''}`);
    if (name === 'help') {
      feedback(help);
      return;
    }
    if (name === 'interrupt') return client.interrupt(root);
    const snapshot = await client.inspect();
    const review = snapshot.messages.filter((mail) => mail.state === 'needs_review');
    if (name === 'review') {
      const matches = args ? review.filter((mail) => mail.id === args) : review;
      feedback(
        matches.length
          ? matches.map(letter).join('\n')
          : '[review] No matching delivery needs review',
      );
      return;
    }
    const summary = `sessions=${String(snapshot.sessions.length)} messages=${String(snapshot.messages.length)} busy=${String(snapshot.busy.length)} needs-review=${String(review.length)}`;
    if (name === 'status') {
      feedback(
        `[status] root=${root} ${snapshot.busy.includes(root) ? 'busy' : 'idle'} ${summary}`,
      );
      return;
    }
    feedback(
      [
        `[inspect] ${summary}`,
        ...snapshot.sessions.map(
          (actor) =>
            `[session] ${actor.id} profile=${actor.profile ?? '-'} parent=${actor.parent ?? '-'} state=${actor.stopped ? 'stopped' : snapshot.busy.includes(actor.id) ? 'busy' : 'idle'}`,
        ),
        ...snapshot.messages.map(letter),
        '[inspect-end]',
      ].join('\n'),
    );
  }

  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
  const streams = [process.stdin, process.stdout, process.stderr];
  for (const signal of signals) process.on(signal, requestClose);
  for (const stream of streams) stream.on('error', terminalLoss);
  process.stdin.once('end', requestClose);
  process.stdin.once('close', requestClose);
  process.on('uncaughtException', terminalLoss);
  let problem: Error | undefined;
  try {
    if (process.stdin.readableEnded || process.stdin.destroyed) return 0;
    host = start(options, {
      async bind(binding, signal) {
        signal.throwIfAborted();
        if (lifecycle.gated) throw new Error('Dokana is closing');
        root = binding.id;
        epoch = binding.epoch;
        view = new InteractiveMode(binding.runtime, {
          ...viewOptions,
          startupDiagnostics: [...binding.runtime.diagnostics],
          hosted: { version: HOSTED_INTERACTIVE_API_VERSION, commands, onAction },
        });
        await view.init();
        signal.throwIfAborted();
        detachPi = binding.runtime.session.subscribe((event) => {
          if (event.type === 'turn_start') nativeError = undefined;
          if (event.type === 'message_end' && event.message.role === 'assistant') {
            const reason = event.message.stopReason;
            nativeError = reason === 'error' || reason === 'length' ? reason : undefined;
          }
        });
      },
      gate,
      cleanup() {
        detachPi?.();
        view?.stop();
      },
      onEvent,
    });
    epoch ??= host.engineEpoch;
    const ready = await Promise.race([host.ready, stopping.promise]);
    if (ready && host.ownership === 'open') {
      if (!view || ready.root !== root || ready.engineEpoch !== epoch)
        throw new Error('Dokana ready does not match the bound Pi view');
      const initial = await Promise.race([
        host.client.inspect(),
        stopping.promise,
        host.closePromise,
      ]);
      if (initial && !lifecycle.closeRequested) {
        if (initial.sequence >= lastSequence) {
          const observed = initial.runs.find((candidate) => candidate.sessionId === root);
          run =
            observed?.runId && !observed.outcome
              ? { runId: observed.runId, generation: observed.generation }
              : undefined;
        }
        feedback(
          `Dokana ready: ${options.entry.name} root=${ready.root} branch=${ready.branch ?? '-'}`,
        );
        for (const mail of initial.messages)
          if (mail.state === 'needs_review') needsReview(mail.id);
        if (!lifecycle.gated) view.setHostedReady();
        await Promise.race([view.run(), stopping.promise, host.closePromise]);
      }
    }
  } catch (error) {
    if (!lifecycle.closeRequested || host?.ownership === 'fatal')
      problem = error instanceof Error ? error : new Error(String(error));
  } finally {
    requestClose();
    try {
      await host?.close();
    } catch (error) {
      problem = error instanceof Error ? error : new Error(String(error));
    } finally {
      if (host?.ownership === 'fatal') {
        const { error, exitReady } = await host.fatal;
        problem = error;
        await exitReady;
        // Terminal teardown may itself fail after a hangup. Do not block fatal process exit.
        try {
          view?.stop();
        } catch {
          /* The Host already recorded the fault. */
        }
      }
      for (const signal of signals) process.off(signal, requestClose);
      for (const stream of streams) stream.off('error', terminalLoss);
      process.stdin.off('end', requestClose);
      process.stdin.off('close', requestClose);
      process.off('uncaughtException', terminalLoss);
    }
  }
  if (problem !== undefined) throw problem;
  if (terminalProblem) throw terminalProblem;
  return 0;
}
