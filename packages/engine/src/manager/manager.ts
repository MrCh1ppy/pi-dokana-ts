import { randomUUID } from 'node:crypto';
import { lstat, mkdir, realpath } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { messageId, sessionId } from '../core/engine.js';
import type { MessageId, SessionId } from '../core/engine.js';
import { RpcError } from '../core/rpc.js';
import type { Change, StoredActor } from '../core/store.js';
import type { Point, RoleSpec } from '../core/wire.js';
import { AgentWorkerClient, type RuntimeHandlers, type RuntimePeer } from '../runtime/client.js';
import type { AgentEvent, AgentInput, AgentPrepare, AgentToolCall } from '../runtime/protocol.js';
import { Storage, type StorageClient } from '../storage/client.js';
import type {
  AdmissionReceipt,
  DokanaChange,
  DokanaEvent,
  DokanaInspection,
  ManagedDokana,
  OpenDokanaOptions,
  RunOutcome,
  UserSubmit,
} from './api.js';

type StoragePeer = Omit<StorageClient, 'prepareRelease'>;
type RuntimeFactory = (epoch: string, handlers: RuntimeHandlers, generation: string) => RuntimePeer;
export interface ManagerPorts<Release = void> {
  storage(
    epoch: string,
    change: (event: Change) => void,
    fault: (error: Error) => void,
  ): StoragePeer & { close(): Promise<Release> };
  runtime: RuntimeFactory;
  /** Omitted only for legacy callers that run the root in a Worker too. */
  root?: RuntimeFactory;
}

type CompletionPolicy = { mode: 'context' } | { mode: 'result'; target: SessionId };
/** Legacy compatibility is a completion policy, not a distinct kind of runtime or input. */
function compatibilityCompletion(parent: SessionId | null): CompletionPolicy {
  return parent === null ? { mode: 'context' } : { mode: 'result', target: parent };
}

interface Run {
  readonly id: string;
  readonly generation: number;
  readonly admitted: Set<MessageId>;
  readonly observed: Set<MessageId>;
  readonly calls: Set<string>;
  readonly idle: Promise<void>;
  readonly releaseIdle: () => void;
  ending: boolean;
  idleReported: boolean;
  settled: boolean;
  interrupted: boolean;
  lastPoint?: Point;
}
interface Slot {
  id?: SessionId;
  readonly worker: RuntimePeer;
  readonly root: boolean;
  readonly role: RoleSpec;
  readonly generation: number;
  readonly completion: CompletionPolicy;
  bound: boolean;
  point?: Point;
  run?: Run;
  closing?: Promise<void>;
}
interface Recipient {
  tail: Promise<void>;
  pending: number;
  draining: boolean;
  dirty: boolean;
}

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
// Provider error bodies can contain arbitrary request data. Only display known summaries.
function turnFailure(error: string | undefined) {
  switch (error) {
    case 'No model selected':
    case 'Model stopped: length':
    case 'Session settled without a final assistant text':
      return error;
    default:
      return 'Model turn failed';
  }
}
const rejected = (message: string) => new RpcError(message, 'not-applied', 'DENIED');
const staleRun = () =>
  new RpcError('No matching run available to steer', 'not-applied', 'STALE_RUN');
const knownRejection = (error: unknown) =>
  error instanceof RpcError && error.outcome === 'not-applied';
const nonempty = (value: unknown): value is string => typeof value === 'string' && !!value.trim();
const noop = () => undefined;
const textLimit = 65_536;
const closeGraceMs = 5_000;
const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT';

async function explicitPath(input: string) {
  const absolute = resolve(input);
  try {
    return await realpath(absolute);
  } catch (error) {
    if (!missing(error)) throw error;
    return join(await realpath(dirname(absolute)), basename(absolute));
  }
}

async function sessionMode(file: string) {
  try {
    const stat = await lstat(file);
    if (!stat.isFile() || (await realpath(file)) !== file)
      throw rejected('Session path is not a canonical regular file');
    return 'existing' as const;
  } catch (error) {
    if (!missing(error)) throw error;
    return 'new' as const;
  }
}

export async function openDokana(options: OpenDokanaOptions): Promise<ManagedDokana> {
  const { timing } = options;
  return startManager(options, {
    storage: (epoch, change, fault) => new Storage(epoch, change, fault, timing),
    runtime: (epoch, handlers, generation) =>
      new AgentWorkerClient(epoch, handlers, generation, timing ? { timing } : {}),
  });
}

/** Shared state machine for legacy and supervised launches. */
export async function startManager<Release = void>(
  options: OpenDokanaOptions,
  ports: ManagerPorts<Release>,
  engineEpoch: string = randomUUID(),
  onEvent?: (event: DokanaEvent) => void,
): Promise<ManagedDokana<Release>> {
  let workspace: string;
  let sessionDir: string;
  const slots = new Map<SessionId, Slot>();
  const owned = new Set<Slot>();
  const recipients = new Map<SessionId, Recipient>();
  const runs = new Map<SessionId, DokanaInspection['runs'][number] & { runId: string }>();
  const stopped = new Set<SessionId>();
  const paused = new Set<SessionId>();
  const blocking = new Set<SessionId>();
  const listeners = new Set<(event: DokanaEvent) => void>();
  if (onEvent) listeners.add(onEvent);
  const work = new Set<Promise<unknown>>();
  let phase: 'startup' | 'open' | 'fault' | 'closing' | 'closed' = 'startup';
  let failure: Error | undefined;
  let storageReady = false;
  let unprovenDisposal: unknown;
  let closing: Promise<Release> | undefined;
  let sequence = 0;
  let durableRevision = 0;
  let workerGeneration = 0;
  const entry = structuredClone(options.entry);
  const fallbackModel = structuredClone(entry.model ?? options.defaultModel);
  let cached: Awaited<ReturnType<StoragePeer['snapshot']>> = { sessions: [], messages: [] };

  function publish(change: DokanaChange) {
    const event: DokanaEvent = Object.freeze({ ...change, engineEpoch, sequence: ++sequence });
    const subscribed = [...listeners];
    queueMicrotask(() => {
      for (const listener of subscribed) {
        if (!listeners.has(listener)) continue;
        try {
          listener(event);
        } catch {
          // An observer is not part of the durable mutation or runtime lifecycle.
        }
      }
    });
  }
  function trip(cause: unknown) {
    if (phase === 'closed' || failure) return;
    failure = cause instanceof Error ? cause : new Error(errorText(cause));
    if (phase !== 'closing') phase = 'fault';
    publish({ type: 'fault', message: failure.message });
    // Stop execution immediately, but retain the storage fence until explicit close.
    for (const slot of owned) void retire(slot).catch(noop);
  }
  const storage = ports.storage(
    engineEpoch,
    (event) => {
      if (phase !== 'startup' && phase !== 'open' && (phase !== 'closing' || failure)) return;
      if (event.type === 'session' && event.state === 'stopped') {
        stopped.add(event.sessionId);
        const run = slots.get(event.sessionId)?.run;
        if (run?.idleReported) run.releaseIdle();
      }
      durableRevision++;
      publish(event);
    },
    trip,
  );
  const isOpen = () => phase === 'open';
  function check() {
    if (!isOpen()) throw rejected(failure?.message ?? 'Engine is not open');
  }
  function startup() {
    if (phase !== 'startup') throw failure ?? rejected('Startup was revoked');
  }
  function owns(slot: Slot) {
    return (
      (phase === 'open' || phase === 'closing') &&
      !failure &&
      !!slot.id &&
      slots.get(slot.id) === slot &&
      !stopped.has(slot.id) &&
      !slot.closing
    );
  }
  function authorize(slot: Slot, run?: Run) {
    check();
    if (!owns(slot) || (run && (slot.run !== run || run.ending || run.interrupted)))
      throw rejected('Expired runtime or run');
  }
  async function write<T>(operation: () => Promise<T>, duringClose = false) {
    if (!(duringClose && phase === 'closing' && !failure)) check();
    try {
      return await operation();
    } catch (error) {
      if (!knownRejection(error)) trip(error);
      throw error;
    }
  }
  function track<T>(promise: Promise<T>): Promise<T> {
    work.add(promise);
    void promise.then(
      () => work.delete(promise),
      () => work.delete(promise),
    );
    return promise;
  }
  function recipient(id: SessionId): Recipient {
    let lane = recipients.get(id);
    if (!lane) {
      lane = { tail: Promise.resolve(), pending: 0, draining: false, dirty: false };
      recipients.set(id, lane);
    }
    return lane;
  }
  function enqueue<T>(id: SessionId, operation: () => Promise<T>): Promise<T> {
    const lane = recipient(id);
    lane.pending++;
    const task = lane.tail.then(operation).finally(() => {
      lane.pending--;
      if (!lane.pending && !lane.draining && !slots.has(id)) recipients.delete(id);
    });
    lane.tail = task.then(noop, noop);
    return track(task);
  }
  function retire(slot: Slot, isolatedCrash = false) {
    if (!slot.closing) {
      // Record the exception before installing the shared retirement promise. An ordinary
      // close, a role with built-ins, or an unresolved shutdown must never use this path.
      const canSealCrash = isolatedCrash && isOpen() && slot.role.tools.length === 0;
      if (slot.id && slots.get(slot.id) === slot) slots.delete(slot.id);
      slot.run?.releaseIdle();
      slot.closing = Promise.resolve()
        .then(() => slot.worker.close())
        .catch((error: unknown) => {
          if (
            !canSealCrash ||
            !isOpen() ||
            !(error instanceof RpcError) ||
            error.code !== 'RUNTIME_EXITED'
          )
            throw error;
          // Runtime confirmed spontaneous thread exit, not force termination. With no
          // built-ins, any authorized effects were mediated by Manager and still need review.
        })
        .then(() => {
          owned.delete(slot);
        });
    }
    return slot.closing;
  }
  function createRuntime(role: RoleSpec, parent: SessionId | null): Slot {
    const selected = structuredClone(role);
    const generation = ++workerGeneration;
    const root = parent === null;
    // The worker callbacks belong to this particular slot, not just to its eventual actor ID.
    const holder: { slot?: Slot } = {};
    const worker = (root ? (ports.root ?? ports.runtime) : ports.runtime)(
      engineEpoch,
      {
        event: (event) => {
          if (holder.slot) receive(holder.slot, event);
        },
        tool: (call) => {
          if (!holder.slot) throw rejected('Runtime is not prepared');
          return tool(holder.slot, call);
        },
        fault: (error) => {
          if (!holder.slot || phase === 'startup') trip(error);
          else if (owns(holder.slot)) isolate(holder.slot, error);
          else if (root) trip(error);
          else if (
            holder.slot.id &&
            stopped.has(holder.slot.id) &&
            slots.get(holder.slot.id) === holder.slot
          ) {
            void retire(holder.slot).catch(trip);
          }
        },
      },
      String(generation),
    );
    const slot: Slot = {
      role: selected,
      completion: compatibilityCompletion(parent),
      worker,
      generation,
      root,
      bound: false,
    };
    holder.slot = slot;
    owned.add(slot);
    return slot;
  }
  function assertPosition(point: Point, expected: Pick<Point, 'workspace' | 'file' | 'pi'>) {
    if (
      point.workspace !== expected.workspace ||
      point.file !== expected.file ||
      point.pi !== expected.pi
    )
      throw new Error('Runtime history identity changed');
  }
  async function position(slot: Slot): Promise<Point> {
    if (!owns(slot)) throw rejected('Expired runtime');
    try {
      const at = await slot.worker.position();
      if (!owns(slot)) throw rejected('Expired runtime');
      if (!slot.point) throw new Error('Runtime is not prepared');
      assertPosition(at, slot.point);
      return at;
    } catch (error) {
      if (slot.root && owns(slot)) isolate(slot, error);
      throw error;
    }
  }
  async function activePosition(id: SessionId) {
    const target = slots.get(id);
    if (!target?.point || !target.bound || !owns(target)) return;
    try {
      return await position(target);
    } catch (error) {
      if (owns(target)) throw error;
      // Retirement may race a cross-recipient acceptance capture. Storage then uses cold proof.
      return undefined;
    }
  }
  async function prepareActor(actor: StoredActor): Promise<Slot> {
    if (actor.parent === null) throw rejected('Root runtime cannot be replaced');
    if (!actor.profile) throw rejected('Child has no trusted profile');
    const slot = createRuntime(options.profile(actor.profile), actor.parent);
    slot.id = actor.id;
    slots.set(actor.id, slot);
    const history = actor.history ?? join(sessionDir, `${randomUUID()}.jsonl`);
    try {
      const point = await slot.worker.prepare({
        workspace,
        file: history,
        agentDir: resolve(options.agentDir),
        role: slot.role,
        mode: actor.history ? 'existing' : 'new',
        ...(fallbackModel ? { defaultModel: fallbackModel } : {}),
      });
      authorize(slot);
      assertPosition(point, { workspace, file: history, pi: actor.pi ?? point.pi });
      slot.point = point;
      await write(() => storage.bind(actor.id, point));
      authorize(slot);
      slot.bound = true;
      await slot.worker.activate({
        id: actor.id,
        parent: actor.parent,
      });
      authorize(slot);
      return slot;
    } catch (error) {
      await retire(slot).catch(trip);
      throw error;
    }
  }
  function begin(slot: Slot, id: SessionId): Run {
    const idle = Promise.withResolvers<undefined>();
    const run: Run = {
      id: randomUUID(),
      idle: idle.promise,
      releaseIdle: () => {
        idle.resolve(undefined);
      },
      generation: slot.generation,
      admitted: new Set(),
      observed: new Set(),
      calls: new Set(),
      ending: false,
      idleReported: false,
      settled: false,
      interrupted: false,
    };
    slot.run = run;
    const identity = runIdentity(id, run);
    runs.set(id, { ...identity, text: '' });
    // Local admission: reset the projection before any streamed output. This does not prove
    // the worker has begun its provider turn (or that the run will complete successfully).
    publish({ type: 'run_start', ...identity });
    return run;
  }
  function runIdentity(id: SessionId, run: Run) {
    return { sessionId: id, generation: run.generation, runId: run.id };
  }
  function finish(id: SessionId, run: Run, outcome: RunOutcome, reason?: string) {
    const view = runs.get(id);
    if (view?.runId !== run.id || view.outcome) return;
    const completion = { outcome, ...(outcome === 'failed' && reason ? { reason } : {}) };
    runs.set(id, { ...view, ...completion });
    publish({ type: 'run_end', ...runIdentity(id, run), ...completion });
  }
  async function admit(
    slot: Slot,
    id: SessionId,
    input:
      | Omit<AgentInput & { kind: 'user' }, 'runId'>
      | Omit<AgentInput & { kind: 'mail' }, 'runId'>,
  ): Promise<Omit<AdmissionReceipt, 'requestId'>> {
    authorize(slot);
    const prior = slot.run;
    if (prior?.ending || prior?.interrupted) throw rejected('Runtime run is ending');
    const run = prior ?? begin(slot, id);
    const payload = { ...input, runId: run.id };
    if (input.kind === 'mail') run.admitted.add(input.message.id);
    try {
      if (prior) await slot.worker.steer(payload);
      else await slot.worker.admit(payload);
    } catch (error) {
      if (input.kind === 'mail' && knownRejection(error)) run.admitted.delete(input.message.id);
      if (owns(slot) && !knownRejection(error)) isolate(slot, error);
      if (owns(slot) && !prior && !run.ending) {
        delete slot.run;
        run.releaseIdle();
        finish(id, run, 'failed', 'Runtime rejected input admission');
      }
      throw error;
    }
    return { ...runIdentity(id, run), disposition: prior ? 'steered' : 'started' };
  }
  function receive(slot: Slot, event: AgentEvent) {
    const id = slot.id;
    const run = slot.run;
    if (!id || slots.get(id) !== slot || run?.id !== event.runId) return;
    if (event.type === 'idle') {
      run.idleReported = true;
      // Stop has revoked durable authority, but this exact generation may prove it exited.
      if (stopped.has(id)) run.releaseIdle();
    }
    if (!owns(slot)) return;
    const identity = runIdentity(id, run);
    if (event.type === 'text') {
      if (run.ending) return;
      const view = runs.get(id);
      if (view?.runId === run.id) {
        runs.set(id, { ...view, text: (view.text + event.delta).slice(-textLimit) });
        publish({ type: 'text', ...identity, text: event.delta });
      }
      return;
    }
    if (event.type === 'settled' || event.type === 'idle') run.ending = true;
    void enqueue(id, async () => {
      if (!owns(slot) || slot.run !== run) return;
      switch (event.type) {
        case 'started':
          return;
        case 'tool_start':
        case 'tool_end':
          if (!run.settled)
            publish({ type: event.type, ...identity, name: event.name, callId: event.callId });
          return;
        case 'observed':
          if (run.settled || event.message.to !== id || !run.admitted.has(event.message.id)) return;
          if (!slot.point) throw new Error('Runtime observed mail before preparation');
          assertPosition(event.point, slot.point);
          run.lastPoint = event.point;
          if (await write(() => storage.observe(id, event.message), true))
            run.observed.add(event.message.id);
          return;
        case 'settled': {
          if (run.settled) return;
          if (!slot.point) throw new Error('Runtime settled before preparation');
          assertPosition(event.point, slot.point);
          run.lastPoint = event.point;
          run.settled = true;
          const outcome: RunOutcome = event.aborted
            ? 'cancelled'
            : event.error
              ? 'failed'
              : 'success';
          const policy = slot.completion;
          const body =
            policy.mode === 'result' && outcome === 'success' && nonempty(event.body)
              ? event.body
              : undefined;
          const targetPoint =
            body && policy.mode === 'result' ? await activePosition(policy.target) : undefined;
          const recipientId = await write(
            () =>
              storage.settle(
                id,
                event.point,
                [...run.observed],
                { ...policy, outcome, ...(body ? { body } : {}) },
                targetPoint,
              ),
            true,
          );
          if (!owns(slot)) return;
          finish(id, run, outcome, outcome === 'failed' ? turnFailure(event.error) : undefined);
          if (recipientId) wake(recipientId);
          return;
        }
        case 'idle': {
          if (!run.settled)
            finish(
              id,
              run,
              run.interrupted ? 'cancelled' : 'failed',
              'Idle without proven settlement',
            );
          const at = run.lastPoint ?? (phase === 'closing' ? undefined : await position(slot));
          await write(() => storage.interrupt(id, 'Idle without proven settlement', at), true);
          if (!owns(slot)) return;
          delete slot.run;
          run.releaseIdle();
          if (slot.completion.mode === 'result' && phase === 'open') await retire(slot).catch(trip);
          wake(id);
          return;
        }
      }
    }).catch((error: unknown) => {
      if (owns(slot)) isolate(slot, error);
    });
  }
  function isolate(slot: Slot, cause: unknown) {
    const id = slot.id;
    if (!id || !owns(slot)) return;
    const run = slot.run;
    if (slot.root) {
      if (run) finish(id, run, 'failed', 'Root runtime fault before run completion');
      trip(cause);
      return;
    }
    paused.add(id);
    const retired = retire(slot, true);
    void retired.catch(trip);
    publish({
      type: 'session_fault',
      sessionId: id,
      generation: slot.generation,
      ...(run ? { runId: run.id } : {}),
      message: errorText(cause),
    });
    if (run) finish(id, run, 'failed', 'Runtime fault before run completion');
    void enqueue(id, async () => {
      await retired;
      if (phase !== 'open' && phase !== 'closing') return;
      await write(() => storage.interrupt(id, `Runtime fault; ${errorText(cause)}`), true);
    }).catch(trip);
  }
  async function tool(slot: Slot, call: AgentToolCall): Promise<unknown> {
    const run = slot.run;
    const id = slot.id;
    if (
      !['spawn', 'send', 'stop'].includes(call.type) ||
      !id ||
      run?.id !== call.runId ||
      !nonempty(call.callId)
    )
      throw rejected('Unknown tool call');
    authorize(slot, run);
    return enqueue(id, async () => {
      authorize(slot, run);
      if (run.calls.has(call.callId)) throw rejected('Duplicate tool call');
      run.calls.add(call.callId);
      const snapshot = await storage.snapshot();
      authorize(slot, run);
      const self = snapshot.sessions.find((actor) => actor.id === id && !actor.stopped);
      if (!self || blocking.has(id)) throw rejected('Caller is not live');
      const policy = slot.role.capabilities;
      const trigger = run.observed.values().next().value ?? null;
      if (call.type === 'spawn') {
        if (
          !nonempty(call.profile) ||
          !policy.spawnProfiles.includes(call.profile) ||
          !nonempty(call.message)
        )
          throw rejected('Forbidden child profile or empty input');
        // Resolve on the host before admitting the durable child, never from a model path.
        options.profile(call.profile);
        const child = await write(() => storage.spawn(id, call.profile, call.message, trigger));
        wake(child);
        return child;
      }
      const target = sessionId(call.target);
      const relative = snapshot.sessions.find((actor) => actor.id === target && !actor.stopped);
      const edge =
        relative?.parent === id
          ? 'child'
          : relative && self.parent === target
            ? 'parent'
            : undefined;
      if (!edge || blocking.has(target)) throw rejected('Not a live direct relative');
      if (call.type === 'send') {
        if (!policy.sendMessageTo.includes(edge) || !nonempty(call.content))
          throw rejected('Forbidden recipient or empty content');
        const at = await activePosition(target);
        authorize(slot, run);
        if (blocking.has(id) || blocking.has(target)) throw rejected('Endpoint is stopping');
        await write(() => storage.send(id, target, call.content, trigger, at));
        wake(target);
        return 'Submitted';
      }
      if (edge !== 'child' || !policy.stopChildren) throw rejected('Forbidden stop');
      const fenced = busyIds().filter((key) => key !== target);
      blocking.add(target);
      try {
        await write(() => storage.stop(id, target, fenced));
        stopped.add(target);
        const targetSlot = slots.get(target);
        if (targetSlot) {
          if (targetSlot.run) finish(target, targetSlot.run, 'cancelled');
          try {
            await quiesce(targetSlot, true);
            await retire(targetSlot);
          } catch (error) {
            unprovenDisposal = error;
            trip(error);
            throw error;
          }
        }
        return 'Stopped';
      } finally {
        blocking.delete(target);
        wake(target);
      }
    });
  }

  async function drainOne(id: SessionId) {
    if (!isOpen() || stopped.has(id) || blocking.has(id) || paused.has(id)) return false;
    const next = await storage.next(id);
    if (!next || !isOpen() || blocking.has(id) || stopped.has(id) || paused.has(id)) return false;
    const { actor, message } = next;
    let slot = slots.get(id);
    if (slot?.run?.ending || slot?.run?.interrupted) return false;
    let at: Point | undefined;
    let attempted = false;
    try {
      slot ??= await prepareActor(actor);
      const point = await position(slot);
      at = point;
      if (slot.run?.ending || slot.run?.interrupted || blocking.has(id) || stopped.has(id))
        return false;
      const delivery = await write(() => storage.attempt(message.id, point));
      attempted = true;
      slot.bound = true;
      if (blocking.has(id) || stopped.has(id)) throw rejected('Recipient is stopping');
      await admit(slot, id, { kind: 'mail', message: delivery });
      return true;
    } catch (error) {
      if (!isOpen() || stopped.has(id)) return false;
      // Ordered finalization owns existing attempts in an ending run. Do not
      // turn that run's previously observed mail into review ahead of settlement.
      if (
        attempted &&
        slot?.run &&
        (slot.run.ending ||
          slot.run.interrupted ||
          (error instanceof RpcError && error.code === 'STALE_RUN'))
      )
        return false;
      await write(() =>
        storage.interrupt(id, `Delivery interrupted; ${errorText(error)}`, at, message.id),
      );
      return false;
    }
  }
  function wake(id: SessionId) {
    if (phase !== 'open' || stopped.has(id) || paused.has(id)) return;
    const lane = recipient(id);
    lane.dirty = true;
    if (lane.draining) return;
    lane.draining = true;
    void enqueue(id, async () => {
      lane.dirty = false;
      return drainOne(id);
    }).then(
      (delivered) => {
        lane.draining = false;
        if (delivered || lane.dirty) wake(id);
        else if (!lane.pending && !slots.has(id)) recipients.delete(id);
      },
      (error: unknown) => {
        lane.draining = false;
        trip(error);
      },
    );
  }
  function busyIds() {
    return [
      ...new Set([
        ...blocking,
        ...[...recipients].filter(([, lane]) => lane.pending || lane.draining).map(([id]) => id),
        ...[...owned]
          .filter((slot) => !slot.point || !!slot.run || !!slot.closing)
          .flatMap((slot) => (slot.id ? [slot.id] : [])),
      ]),
    ];
  }
  async function readSnapshot() {
    while (isOpen()) {
      const revision = durableRevision;
      const snapshot = await storage.snapshot();
      if (isOpen() && revision === durableRevision) {
        cached = snapshot;
        return;
      }
    }
  }
  async function quiesce(slot: Slot, stopping = false) {
    const run = slot.run;
    const live = () => (stopping ? !!slot.id && slots.get(slot.id) === slot : owns(slot));
    if (!run || !live()) return;
    run.interrupted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.all([
          slot.worker.abort(),
          stopping && run.idleReported ? Promise.resolve() : run.idle,
        ]),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(`Runtime ${slot.id ?? '?'} did not quiesce`));
          }, closeGraceMs);
        }),
      ]);
    } catch (error) {
      if (live()) throw error;
      // A concurrent fault has already revoked this slot and is proving its exit.
    } finally {
      clearTimeout(timer);
    }
  }
  function close(): Promise<Release> {
    if (!closing) {
      phase = 'closing';
      closing = (async () => {
        try {
          // Keep workers and event lanes live while legal pre-close observations settle.
          const initial = [...owned];
          const quiet = await Promise.allSettled(
            initial.map((slot) => quiesce(slot, !!slot.id && stopped.has(slot.id))),
          );
          const retired = await Promise.allSettled([...owned].map((slot) => retire(slot)));
          while (work.size) await Promise.allSettled([...work]);
          const errors: unknown[] = [];
          if (unprovenDisposal) errors.push(unprovenDisposal);
          for (const outcome of [...quiet, ...retired]) {
            if (outcome.status === 'rejected') errors.push(outcome.reason);
          }
          // Even force-termination cannot prove side effects of an unquiesced external tool stopped.
          if (errors.length)
            throw new AggregateError(errors, 'Runtime retirement is not proven; writer retained');
          if (!failure && storageReady)
            for (const { id, point } of initial) {
              if (id && point)
                await write(
                  () => storage.interrupt(id, 'Engine closed with incomplete admission'),
                  true,
                );
            }
          const release = await storage.close();
          phase = 'closed';
          return release;
        } finally {
          listeners.clear();
        }
      })();
    }
    return closing;
  }

  try {
    workspace = await realpath(options.workspace);
    await Promise.all(
      [options.sessionDir, options.state].map((path) =>
        mkdir(resolve(path), { recursive: true, mode: 0o700 }),
      ),
    );
    sessionDir = await realpath(options.sessionDir);
    const state = await realpath(options.state);
    const file = options.sessionFile
      ? await explicitPath(options.sessionFile)
      : join(sessionDir, `${randomUUID()}.jsonl`);
    if (!options.sessionFile && options.branchLeaf !== undefined)
      throw rejected('A branch leaf requires an existing session');
    startup();
    await storage.lock({ state, workspace, file });
    startup();
    const mode = options.sessionFile ? await sessionMode(file) : 'new';
    startup();
    if (mode === 'new' && options.branchLeaf !== undefined)
      throw rejected('A branch leaf requires an existing session');
    const rootSlot = createRuntime(entry, null);
    const prepare: AgentPrepare = {
      workspace,
      agentDir: resolve(options.agentDir),
      file,
      role: rootSlot.role,
      ...(options.defaultModel ? { defaultModel: options.defaultModel } : {}),
      mode,
      ...(options.branchLeaf !== undefined ? { leaf: options.branchLeaf } : {}),
    };
    const point = await rootSlot.worker.prepare(prepare);
    startup();
    const root = sessionId(point.pi);
    const branch = point.branch;
    assertPosition(point, { workspace, file, pi: root });
    rootSlot.id = root;
    rootSlot.point = point;
    slots.set(root, rootSlot);
    await storage.init({ workspace, root, file, branch }, point);
    rootSlot.bound = true;
    startup();
    await rootSlot.worker.activate({ id: root });
    startup();
    const actual = await rootSlot.worker.position();
    startup();
    assertPosition(actual, point);
    const resume = await storage.recover(actual);
    storageReady = true;
    startup();
    cached = await storage.snapshot();
    startup();
    phase = 'open';
    for (const id of resume) wake(id);

    async function submit(raw: unknown): Promise<AdmissionReceipt> {
      check();
      if (typeof raw !== 'object' || !raw || Array.isArray(raw))
        throw rejected('Invalid user submission');
      const request = raw as Record<string, unknown>;
      const {
        requestId,
        sessionId: rawId,
        text,
        mode,
        expectedRunId,
        expectedGeneration,
      } = request;
      if (!nonempty(requestId) || !nonempty(rawId) || (mode !== 'prompt' && mode !== 'steer'))
        throw rejected('Invalid user submission');
      const id = sessionId(rawId);
      if (!nonempty(text)) throw rejected('Empty prompt');
      return enqueue(id, async () => {
        check();
        let slot = slots.get(id);
        if (mode === 'steer') {
          const run = slot?.run;
          if (
            !slot ||
            !run ||
            run.id !== expectedRunId ||
            run.generation !== expectedGeneration ||
            run.ending ||
            run.interrupted ||
            blocking.has(id) ||
            stopped.has(id) ||
            !owns(slot)
          )
            throw staleRun();
          const receipt = await admit(slot, id, { kind: 'user', text });
          wake(id);
          return { requestId, ...receipt };
        }
        if (blocking.has(id) || stopped.has(id)) throw rejected('Session is stopping');
        if (!slot || paused.has(id)) {
          const { sessions, messages } = await storage.snapshot();
          check();
          const actor = sessions.find((item) => item.id === id && !item.stopped);
          if (!actor || blocking.has(id) || stopped.has(id)) throw rejected('No live session');
          if (
            paused.has(id) &&
            messages.some((item) => item.to === id && item.state === 'needs_review')
          )
            throw rejected('Recipient requires operator review');
          slot ??= await prepareActor(actor);
        }
        if (blocking.has(id) || stopped.has(id)) throw rejected('Session is stopping');
        paused.delete(id);
        const receipt = await admit(slot, id, { kind: 'user', text });
        wake(id);
        return { requestId, ...receipt };
      });
    }

    return {
      root,
      branch,
      async prompt(id, text) {
        await submit({
          requestId: randomUUID(),
          sessionId: id,
          mode: 'prompt',
          text,
        } satisfies UserSubmit);
      },
      submit,
      async interrupt(raw) {
        check();
        const id = sessionId(raw);
        const { request } = await enqueue<{ request: Promise<void> | undefined }>(id, () => {
          check();
          const slot = slots.get(id);
          const run = slot?.run;
          if (!slot || !run || run.ending || run.interrupted || blocking.has(id) || stopped.has(id))
            return Promise.resolve({ request: undefined });
          run.interrupted = true;
          // Let ordered Runtime events drain while the worker aborts the actual run.
          const request = track(
            slot.worker.abort().catch((error: unknown) => {
              if (owns(slot)) {
                if (!knownRejection(error)) isolate(slot, error);
                else if (slot.run === run) run.interrupted = false;
              }
              throw error;
            }),
          );
          return Promise.resolve({ request });
        });
        await request;
      },
      async inspect() {
        if (phase !== 'fault') {
          check();
          await track(readSnapshot());
        }
        return {
          engineEpoch,
          sequence,
          sessions: cached.sessions.map((actor) => ({ ...actor })),
          messages: cached.messages.map((letter) => ({ ...letter })),
          busy: busyIds(),
          runs: [...runs.values()].map((run) => ({ ...run })),
          ...(failure ? { fault: failure.message } : {}),
        };
      },
      subscribe(fn) {
        check();
        listeners.add(fn);
        return () => {
          listeners.delete(fn);
        };
      },
      async decide(raw, choice, reason) {
        check();
        const id = messageId(raw);
        if (!['retry', 'abandon'].includes(choice) || !nonempty(reason))
          throw rejected('Invalid review decision');
        return track(
          (async () => {
            const snapshot = await storage.snapshot();
            check();
            const message = snapshot.messages.find((item) => item.id === id);
            if (message?.state !== 'needs_review') throw rejected('Message is not awaiting review');
            if (busyIds().includes(message.to)) throw rejected('Recipient is busy');
            return enqueue(message.to, async () => {
              check();
              if (blocking.has(message.to) || slots.get(message.to)?.run)
                throw rejected('Recipient is busy');
              const at = await activePosition(message.to);
              if (blocking.has(message.to)) throw rejected('Recipient is busy');
              const result = await write(() =>
                storage.decide(
                  id,
                  choice,
                  reason,
                  {
                    busy: false,
                    rootIdle: message.to === root && !slots.get(root)?.run,
                  },
                  at,
                ),
              );
              paused.delete(result.recipient);
              wake(result.recipient);
              return result.replacement;
            });
          })(),
        );
      },
      close,
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanup) {
      throw new AggregateError(
        [error, cleanup],
        'Engine startup failed and cleanup is not proven',
        { cause: cleanup },
      );
    }
    throw error;
  }
}
