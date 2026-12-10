// Historical main-thread orchestration, kept as a test-only reference.
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Controls, Delivery, Instance, OpenInstance } from '../../dist/core/engine.js';
import type { Position, ReadHistory } from '../../dist/core/history.js';
import { sessionId } from '../../dist/core/engine.js';
import type { InstanceToken, SessionId, MessageId } from '../../dist/core/engine.js';
import type { Identity, Letter, StoredActor, Store, Change } from '../../dist/core/store.js';

export interface EngineOptions {
  identity: Identity;
  open: OpenInstance;
  /** Read the current host session, not a captured session ID. */
  current(): Position & { workspace: string; idle?: boolean };
  /** Enqueue a `dokana` custom message with JSON.stringify(message) as content. */
  receive(message: Delivery): void;
  onError(error: unknown): void;
}

export function startEngine(
  options: EngineOptions,
  history: ReadHistory,
  openStore: (
    scope: Identity,
    acceptedLeaf: (to: SessionId) => string | null,
    publish: (event: Change) => void,
  ) => Store,
) {
  const scope = {
    ...options.identity,
    workspace: realpathSync(options.identity.workspace),
    file: resolve(options.identity.file),
  };
  function rootPosition() {
    const pos = options.current();
    if (
      pos.pi !== scope.root ||
      resolve(pos.file) !== scope.file ||
      realpathSync(pos.workspace) !== scope.workspace
    )
      throw new Error('Host identity changed');
    return pos;
  }
  rootPosition();
  // Empty string means the verified initial (empty) root; NULL means no proof.
  const journal = openStore(
    scope,
    (to) => (to === scope.root ? (rootPosition().leaf ?? '') : null),
    notify,
  );
  const actor = (id: SessionId) => journal.actor(id);
  interface Slot {
    instance?: Instance;
    seen: Set<MessageId>;
    token: InstanceToken;
  }
  const slots = new Map<SessionId, Slot>();
  const releasing = new Map<SessionId, Promise<void>>();
  const tasks = new Map<SessionId, Promise<void>>();
  const listeners = new Set<(event: Change) => void>();
  let closed = false,
    closing: Promise<void> | undefined;
  const active = () => !closed;
  function notify(event: Change) {
    Object.freeze(event);
    queueMicrotask(() => {
      for (const fn of listeners) {
        try {
          fn(event);
        } catch (error) {
          options.onError(error);
        }
      }
    });
  }
  // Only share parsed bytes within a synchronous batch without intervening host callbacks.
  function historyBatch(): ReadHistory {
    const files = new Map<string, { parsed: ReturnType<ReadHistory> } | { error: unknown }>();
    return (file) => {
      let snapshot = files.get(file);
      if (!snapshot) {
        try {
          snapshot = { parsed: history(file) };
        } catch (error) {
          snapshot = { error };
        }
        files.set(file, snapshot);
      }
      if ('error' in snapshot) throw snapshot.error;
      return snapshot.parsed;
    };
  }
  function branch(a: StoredActor, leaf?: string | null, read = history) {
    if (!a.pi || !a.history) return undefined;
    const tree = read(a.history)?.project(a.pi, scope.workspace, leaf);
    if (a.cursor && !tree?.active.has(a.cursor)) throw new Error('Saved branch not active');
    return tree;
  }
  function host(read = history) {
    if (closed) throw new Error('Engine closed');
    const p = rootPosition();
    const a = actor(scope.root);
    if (!a) throw new Error('Missing root');
    // New sessions may not have a JSONL until their first assistant message.
    // A non-null saved anchor must always be provable, even before first delivery.
    return { actor: a, position: p, tree: branch(a, p.leaf, read) };
  }
  function review(id: MessageId, reason: string) {
    journal.review(id, reason);
  }
  interface EvidenceBatch {
    root?: ReturnType<typeof host>;
    childLeaf?: () => string | null | undefined;
    read?: ReadHistory;
  }
  function evidence(m: Letter, batch?: EvidenceBatch) {
    const view = m.to === scope.root ? batch?.root : undefined;
    const a = view ? view.actor : actor(m.to);
    if (!a) throw new Error('Missing recipient');
    if ((m.attemptPi && a.pi !== m.attemptPi) || (m.attemptFile && a.history !== m.attemptFile))
      throw new Error('Attempt history identity changed');
    const leaf = view
      ? view.position.leaf
      : m.to === scope.root
        ? rootPosition().leaf
        : batch?.childLeaf
          ? batch.childLeaf()
          : slots.get(m.to)?.instance?.position?.().leaf;
    const tree = view ? view.tree : branch(a, leaf, batch?.read);
    if (m.to === scope.root) {
      if (m.acceptedLeaf === null) return 'unknown acceptance branch';
      for (const anchor of [m.acceptedLeaf, m.anchor]) {
        if (anchor === null) continue;
        if (anchor === '') {
          if (tree ? !tree.linear : leaf !== null) return 'unproven initial branch';
        } else {
          const onAcceptedPath = tree ? tree.active.has(anchor) : leaf === anchor;
          if (!onAcceptedPath) return 'wrong or unproven root branch';
        }
      }
    }
    return tree?.evidence(m, m.anchor) ?? 'no JSONL';
  }
  const historyError = (err: unknown) =>
    err instanceof Error ? err.message : 'Unreadable history';
  function diagnose(m: Letter, batch?: EvidenceBatch) {
    try {
      return evidence(m, batch);
    } catch (err) {
      return historyError(err);
    }
  }
  const inbox = (id: SessionId) => journal.inbox(id);
  function release(id: SessionId) {
    const slot = slots.get(id);
    slots.delete(id); // Invalidate tools and callbacks before abort/dispose.
    if (!slot?.instance) return releasing.get(id);
    return retire(id, slot.instance);
  }
  function retire(id: SessionId, instance: Instance) {
    // Retain a rejected fence until process exit: rejection does not prove disposal.
    const p = Promise.resolve()
      .then(() => instance.close())
      .then(() => {
        releasing.delete(id);
      });
    releasing.set(id, p);
    return p;
  }
  function controls(id: SessionId, slot?: Slot): Controls {
    function authorize() {
      host();
      if (slot && slots.get(id)?.token !== slot.token) throw new Error('Expired instance');
      const self = actor(id);
      if (!self || self.stopped) throw new Error('Session stopped');
      return self;
    }
    return {
      spawn(profile, message) {
        authorize();
        const child = sessionId(randomUUID());
        const trigger = slot?.seen.values().next().value ?? null;
        journal.tx(() => {
          journal.create(child, id, profile ?? null, trigger);
          if (message !== undefined) {
            if (!message.trim()) throw new Error('Empty message');
            journal.insert(id, child, message, 'send', trigger);
          }
        });
        if (message !== undefined) wake(child);
        return child;
      },
      send: async (to, text) => {
        const self = authorize(),
          target = actor(to);
        if (!target || target.stopped || !(self.parent === to || target.parent === id))
          throw new Error('Not a live parent or direct child');
        if (!text.trim()) throw new Error('Empty message');
        journal.insert(id, to, text, 'send', slot?.seen.values().next().value ?? null);
        wake(to);
        await Promise.resolve();
      },
      async stop(child) {
        authorize();
        if (actor(child)?.parent !== id) throw new Error('Not a direct child');
        journal.tx(() => {
          const descendants = journal.descendants(child);
          const live = descendants.filter(
            (row) => !row.stopped || releasing.has(row.id) || tasks.has(row.id),
          );
          if (live.length)
            throw new Error(`Stop descendants first: ${live.map((row) => row.id).join(', ')}`);
          journal.stop(child);
        });
        await release(child);
        await tasks.get(child);
      },
    };
  }
  const next = (id: SessionId) => journal.next(id);
  function settle(a: StoredActor, slot: Slot, body: string | undefined) {
    if (closed || slots.get(a.id) !== slot) return;
    const ids = [...slot.seen];
    slot.seen.clear();
    try {
      host();
      const pos = slot.instance?.position?.();
      if (!pos) throw new Error('Missing Pi position');
      const { leaf } = pos;
      const batch = { childLeaf: () => leaf, read: historyBatch() };
      for (const m of inbox(a.id).filter((m) => ids.includes(m.id))) {
        if (evidence(m, batch) !== 'written to context')
          throw new Error('Settlement lacks matching history');
      }
      journal.settle(a, ids, body, leaf);
      if (body && a.parent) wake(a.parent);
    } catch (error) {
      for (const id of ids) review(id, 'Settlement not proven');
      options.onError(error);
    }
  }
  async function drain(id: SessionId) {
    while (active()) {
      try {
        await releasing.get(id);
      } catch (error) {
        if (!closed) {
          for (const pending of inbox(id).filter((letter) => letter.state === 'pending')) {
            review(pending.id, 'Previous instance close failed; restart process');
          }
        }
        throw error;
      }
      if (closed) return;
      const m = next(id),
        a = actor(id);
      if (!m || !a || a.stopped) return;
      let rejectedProof: string | undefined;
      try {
        host();
        let prior: string;
        try {
          prior = evidence(m);
        } catch (err) {
          rejectedProof = historyError(err);
          throw err;
        }
        if (prior !== 'not in history' && prior !== 'no JSONL') {
          rejectedProof = prior;
          throw new Error(prior);
        }
        let slot = slots.get(id);
        if (id !== scope.root && !slot) {
          if (!a.parent) throw new Error('Missing child parent');
          const fresh: Slot = { seen: new Set(), token: Symbol(id) };
          slots.set(id, fresh);
          const valid = () => !closed && slots.get(id) === fresh;
          const instance = await options.open({ ...a, parent: a.parent }, controls(id, fresh), {
            observed(key) {
              if (valid() && journal.observe(key, id)) {
                fresh.seen.add(key);
              }
            },
            settled(body) {
              settle(a, fresh, body);
            },
            idle() {
              // Run after admission. A new delivery that beat disposal either
              // owns the busy instance or waits for its close, never both.
              async function afterAdmission() {
                while (valid() && tasks.has(id)) await tasks.get(id);
                if (valid() && fresh.instance?.idle() && !next(id)) {
                  let position:
                    | { leaf: string | null | undefined }
                    | { error: unknown }
                    | undefined;
                  const batch = {
                    read: historyBatch(),
                    childLeaf() {
                      if (!position) {
                        try {
                          position = { leaf: fresh.instance?.position?.().leaf };
                        } catch (error) {
                          position = { error };
                        }
                      }
                      if ('error' in position) throw position.error;
                      return position.leaf;
                    },
                  };
                  for (const m of inbox(id).filter(
                    (x) => x.state === 'attempted' || x.state === 'context',
                  ))
                    review(m.id, `Idle without settlement; ${diagnose(m, batch)}`);
                  await release(id);
                }
              }
              void afterAdmission().catch((err: unknown) => {
                options.onError(err);
              });
            },
            error(err) {
              if (valid()) options.onError(err);
            },
          });
          if (!valid()) {
            await retire(id, instance);
            return;
          }
          fresh.instance = instance;
          slot = fresh;
          const pos = instance.position?.();
          if (
            !pos ||
            realpathSync(pos.workspace) !== scope.workspace ||
            pos.file !== instance.history ||
            (a.pi && a.pi !== pos.pi) ||
            (a.history && a.history !== pos.file)
          )
            throw new Error('Driver identity mismatch');
          journal.saveHistory(id, pos);
        }
        host();
        const pos = id === scope.root ? rootPosition() : slot?.instance?.position?.();
        if (!pos) throw new Error('Missing Pi position');
        journal.attempt(m, pos);
        const envelope = { id: m.id, from: m.from, to: id, text: m.text };
        if (id === scope.root) options.receive(envelope);
        else await slot?.instance?.submit(envelope);
      } catch (err) {
        // An open may finish after shutdown revoked its slot. Propagate a failed
        // retirement to close(), even though no more mail can be dispatched.
        if (!active() && releasing.has(id)) throw err;
        if (active()) {
          review(
            m.id,
            `${err instanceof Error ? err.name + ': ' + err.message : 'Delivery failed'}; ${rejectedProof ?? diagnose(m)}`,
          );
          for (const other of inbox(id).filter(
            (x) => x.state === 'attempted' || x.state === 'context',
          ))
            review(other.id, 'Instance interrupted');
          await release(id);
          options.onError(err);
        }
        return;
      }
    }
  }
  function wake(id: SessionId) {
    if (closed || tasks.has(id)) return;
    const task = Promise.resolve()
      .then(() => drain(id))
      .finally(() => {
        tasks.delete(id);
        if (!closed && next(id)) wake(id);
      });
    tasks.set(id, task);
    void task.catch((err: unknown) => {
      options.onError(err);
    });
  }
  try {
    const read = historyBatch();
    const batch = { root: host(read), read };
    for (const m of journal.letters()) {
      if (m.state === 'attempted' || m.state === 'context')
        review(m.id, `Interrupted; ${diagnose(m, batch)}; completion unknown`);
    }
    const recipients = new Set(
      journal
        .letters()
        .filter((m) => m.state === 'pending')
        .map((m) => m.to),
    );
    for (const id of recipients) if (next(id)) wake(id);
  } catch (err) {
    journal.close();
    throw err;
  }

  return {
    controls: controls(scope.root),
    snapshot() {
      host();
      return {
        sessions: journal.actors(),
        messages: journal.letters(),
        busy: [...new Set([...tasks.keys(), ...slots.keys(), ...releasing.keys()])],
      };
    },
    subscribe(fn: (event: Change) => void) {
      host();
      listeners.add(fn);
      return () => {
        listeners.delete(fn);
      };
    },
    rootObserved(message: Delivery) {
      if (closed) return;
      host();
      if (message.to !== scope.root) return;
      journal.observe(message.id, scope.root, message);
    },
    rootSettled() {
      if (closed) return;
      const view = host();
      const batch = { root: view };
      const ids: MessageId[] = [];
      for (const m of inbox(view.actor.id).filter((x) => x.state === 'context')) {
        const proof = evidence(m, batch);
        if (proof === 'written to context') {
          ids.push(m.id);
        } else review(m.id, `Unproven root settlement; ${proof}`);
      }
      if (ids.length) journal.settle(view.actor, ids, 'root settled', view.position.leaf);
    },
    decide(id: MessageId, choice: 'retry' | 'abandon', reason: string) {
      host();
      if (!['abandon', 'retry'].includes(choice)) throw new Error('Invalid decision');
      if (!reason.trim()) throw new Error('Decision reason required');
      const m = journal.letters().find((x) => x.id === id);
      if (m?.state !== 'needs_review') throw new Error('Message is not awaiting review');
      if (slots.has(m.to) || tasks.has(m.to) || releasing.has(m.to))
        throw new Error('Recipient is busy');
      if (choice === 'retry' && m.to === scope.root && rootPosition().idle !== true)
        throw new Error('Root idle fence required');
      const proof = diagnose(m);
      if (
        choice === 'retry' &&
        m.to === scope.root &&
        proof === 'no JSONL' &&
        (m.acceptedLeaf || m.anchor)
      ) {
        throw new Error('Unsafe retry: no surviving history for the saved root leaf');
      }
      if (
        choice === 'retry' &&
        (actor(m.to)?.stopped ||
          !['no JSONL', 'not in history', 'written to context'].includes(proof))
      )
        throw new Error(`Unsafe retry: ${proof}`);
      const reset = choice === 'retry' && proof === 'no JSONL' && m.to !== scope.root;
      if (reset && (actor(m.to)?.cursor || inbox(m.to).some((x) => x.state === 'done')))
        throw new Error('Previously committed history missing');
      const replacement = journal.tx(() => {
        if (reset) journal.saveHistory(m.to, null);
        journal.abandon(m, `${m.reason ?? ''}; ${choice}: ${reason}; ${proof}`);
        return choice === 'retry'
          ? journal.insert(m.from, m.to, m.text, m.kind, m.trigger, id)
          : undefined;
      });
      wake(m.to);
      return replacement;
    },
    close() {
      if (!closing) {
        closed = true;
        listeners.clear();
        closing = Promise.allSettled([
          ...tasks.values(),
          ...releasing.values(),
          ...Array.from(slots.keys(), release),
        ]).then((results) => {
          const failed = results.find((r) => r.status === 'rejected');
          if (failed) {
            // Do not let GC release the writer lock while a failed driver might still run.
            process.once('exit', () => {
              journal.close();
            });
            throw failed.reason;
          }
          journal.close();
        });
      }
      return closing;
    },
  };
}
