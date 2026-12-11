import { createInterface } from 'node:readline';
import type { Readable } from 'node:stream';
import { messageId } from '@dokana/engine';
import type { Dokana, DokanaEvent, DokanaInspection, DokanaRun, SessionId } from '@dokana/engine';

export const commands = [
  '/select root|ID — view an agent and route input to it',
  '/inspect — list agents and durable deliveries',
  '/interrupt — interrupt the selected agent',
  '/retry ID REASON — retry a delivery after reviewing its effects',
  '/abandon ID REASON — abandon a delivery after review',
  '/quit — release the session writer and exit',
  '/help — show commands',
].join('\n');

interface ShellIO {
  input: Readable;
  write(text: string): void;
  error(text: string): void;
  signal?: AbortSignal;
}

// Model output and tool errors are data, not terminal escape sequences.
// eslint-disable-next-line no-control-regex -- strip untrusted terminal controls
const safe = (text: string) => text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/gu, '');
export const describe = (error: unknown) =>
  safe(error instanceof Error ? error.message : String(error));
const field = (value: string | null | undefined) => (value == null ? '-' : JSON.stringify(value));

/** Owns input and orderly close, but actor authority and model scheduling stay in the engine. */
export async function runLineShell(engine: Dokana, entry: string, io: ShellIO): Promise<number> {
  const input = createInterface({ input: io.input, terminal: false, crlfDelay: Infinity });
  const lines = input[Symbol.asyncIterator]();
  let selected = engine.root;
  const actors = new Set<SessionId>([engine.root]);
  const runs = new Map<SessionId, DokanaRun>();
  let stream: string | undefined;
  const lifecycle = { stopping: false };
  const isStopping = (): boolean => lifecycle.stopping;
  let status = 0;
  let detach: (() => void) | undefined;
  let snapshot: Pick<DokanaInspection, 'engineEpoch' | 'sequence'> | undefined;
  const queued: DokanaEvent[] = [];

  function flushText() {
    if (stream !== undefined) io.write('\n');
    stream = undefined;
  }
  function print(line: string) {
    flushText();
    io.write(`${safe(line)}\n`);
  }
  function stop(failed = false) {
    if (failed) status = 1;
    lifecycle.stopping = true;
    input.close();
  }
  function fault(message: string) {
    flushText();
    io.error(`[fault] ${safe(message)}\n`);
    stop(true);
  }
  function showRunEnd(run: DokanaRun) {
    if (run.outcome)
      print(
        `[run-end ${run.sessionId} #${String(run.generation)}] ${run.outcome}${run.reason ? `: ${run.reason}` : ''}`,
      );
  }
  function showSelected() {
    print(`[selected] ${selected}`);
    const run = runs.get(selected);
    if (run?.text) print(`[text ${run.sessionId} #${String(run.generation)}] ${run.text}`);
    if (run) showRunEnd(run);
  }
  function currentRun(event: { sessionId: SessionId; generation: number }): DokanaRun | undefined {
    const previous = runs.get(event.sessionId);
    if (previous && previous.generation > event.generation) return;
    if (previous?.generation === event.generation) return previous;
    const run = { sessionId: event.sessionId, generation: event.generation, text: '' };
    runs.set(event.sessionId, run);
    return run;
  }
  function receive(event: DokanaEvent) {
    if (!snapshot) {
      queued.push(event);
      return;
    }
    if (event.engineEpoch !== snapshot.engineEpoch || event.sequence <= snapshot.sequence) return;
    snapshot = { engineEpoch: event.engineEpoch, sequence: event.sequence };
    switch (event.type) {
      case 'run_start': {
        const run = currentRun(event);
        if (!run) break;
        runs.set(event.sessionId, {
          sessionId: event.sessionId,
          generation: event.generation,
          text: '',
        });
        if (event.sessionId === selected)
          print(`[run-start ${event.sessionId} #${String(event.generation)}]`);
        break;
      }
      case 'text': {
        const run = currentRun(event);
        if (!run || run.outcome) break;
        runs.set(event.sessionId, { ...run, text: (run.text + event.text).slice(-65_536) });
        if (event.sessionId !== selected) break;
        const key = `${event.sessionId} #${String(event.generation)}`;
        if (stream !== key) {
          flushText();
          io.write(`[text ${key}] `);
          stream = key;
        }
        io.write(safe(event.text));
        break;
      }
      case 'tool_start':
      case 'tool_end': {
        const run = currentRun(event);
        if (run && !run.outcome && event.sessionId === selected)
          print(`[${event.type}] ${event.sessionId} ${event.name} ${event.callId}`);
        break;
      }
      case 'run_end': {
        const run = currentRun(event);
        if (!run || run.outcome) break;
        const ended = {
          ...run,
          outcome: event.outcome,
          ...(event.reason ? { reason: event.reason } : {}),
        };
        runs.set(event.sessionId, ended);
        if (event.sessionId === selected) showRunEnd(ended);
        break;
      }
      case 'session':
        actors.add(event.sessionId);
        print(`[session ${event.state}] ${event.sessionId}`);
        break;
      case 'message':
        if (event.state === 'needs_review')
          print(
            `[needs-review] ${event.messageId} to=${event.sessionId}; /inspect before deciding`,
          );
        break;
      case 'session_fault':
        print(`[session-fault] ${event.sessionId} ${event.message}`);
        break;
      case 'fault':
        fault(event.message);
        break;
    }
  }
  function show(view: DokanaInspection) {
    print(
      `[inspect] sessions=${String(view.sessions.length)} messages=${String(view.messages.length)} busy=${String(view.busy.length)}`,
    );
    for (const actor of view.sessions)
      print(
        `[session] ${actor.id} profile=${field(actor.profile)} parent=${field(actor.parent)} state=${actor.stopped ? 'stopped' : view.busy.includes(actor.id) ? 'busy' : 'idle'}`,
      );
    for (const mail of view.messages)
      print(
        `[mail] ${mail.id} state=${mail.state} kind=${mail.kind} from=${mail.from} to=${mail.to} reason=${field(mail.reason)} text=${field(mail.text)}`,
      );
    for (const run of view.runs) if (run.outcome === 'failed') showRunEnd(run);
    if (view.fault) print(`[inspect-fault] ${view.fault}`);
    print('[inspect-end]');
  }
  function report(error: unknown) {
    if (!isStopping()) {
      flushText();
      io.error(`[error] ${describe(error)}\n`);
    }
  }
  async function dispatch(line: string) {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (!trimmed.startsWith('/')) {
      await engine.prompt(selected, line);
      return;
    }
    const [command, ...words] = trimmed.split(/\s+/u);
    switch (command) {
      case '/select': {
        const target =
          words[0] === 'root' ? engine.root : [...actors].find((id) => id === words[0]);
        if (!target || words.length !== 1) throw new Error('Usage: /select root|ID (see /inspect)');
        selected = target;
        showSelected();
        return;
      }
      case '/inspect': {
        const view = await engine.inspect();
        if (!isStopping()) show(view);
        return;
      }
      case '/interrupt':
        await engine.interrupt(selected);
        return;
      case '/retry':
      case '/abandon': {
        const [id, ...reason] = words;
        if (!id || !reason.length) throw new Error(`Usage: ${command} ID REASON`);
        const choice = command === '/retry' ? 'retry' : 'abandon';
        const replacement = await engine.decide(messageId(id), choice, reason.join(' '));
        if (!isStopping()) print(`[${choice}] ${id}${replacement ? ` -> ${replacement}` : ''}`);
        return;
      }
      case '/quit':
        stop();
        return;
      case '/help':
        print(commands);
        return;
      default:
        throw new Error(`Unknown command: ${command ?? ''}; use /help`);
    }
  }
  const abort = () => {
    stop();
  };
  io.signal?.addEventListener('abort', abort, { once: true });
  if (io.signal?.aborted) stop();
  try {
    if (!isStopping()) {
      detach = engine.subscribe(receive);
      const initial = await engine.inspect();
      snapshot = { engineEpoch: initial.engineEpoch, sequence: initial.sequence };
      for (const actor of initial.sessions) actors.add(actor.id);
      for (const run of initial.runs) runs.set(run.sessionId, run);
      if (initial.fault) fault(initial.fault);
      if (!isStopping()) {
        print(`[ready] Dokana ready: ${entry} root=${engine.root} branch=${engine.branch ?? '-'}`);
        showSelected();
        for (const mail of initial.messages)
          if (mail.state === 'needs_review')
            print(`[needs-review] ${mail.id} to=${mail.to}; /inspect before deciding`);
        for (const event of queued) receive(event);
      }
      queued.length = 0;
    }
    while (!isStopping()) {
      const line = await lines.next();
      if (line.done || isStopping()) break;
      // Selection is synchronous; never await model work before consuming more input.
      void dispatch(line.value).catch(report);
    }
  } catch (error) {
    fault(describe(error));
  } finally {
    lifecycle.stopping = true;
    input.close();
    io.signal?.removeEventListener('abort', abort);
    try {
      await engine.close();
    } catch (error) {
      status = 1;
      flushText();
      io.error(`[close-error] ${describe(error)}\n`);
    } finally {
      detach?.();
      flushText();
    }
  }
  return status;
}
