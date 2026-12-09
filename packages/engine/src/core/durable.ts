import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Controls, Delivery, Instance, OpenInstance } from './engine.js';
import { history } from './history.js';
import type { Position } from './history.js';
import { Journal } from './journal.js';
import type { Identity, Letter, StoredActor } from './journal.js';

export interface EngineOptions {
  database: string;
  identity: Identity;
  open: OpenInstance;
  /** Read the current host session, not a captured session ID. */
  current(): Position & { workspace: string; idle?: boolean };
  /** Enqueue a `dokana` custom message with JSON.stringify(message) as content. */
  receive(message: Delivery): void;
  onError(error: unknown): void;
}

export function openEngine(options: EngineOptions) {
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
  const journal = new Journal(options.database, scope, (to) =>
    to === scope.root ? (rootPosition().leaf ?? '') : null,
  );
  const { db } = journal;
  const actor = (id: string) => journal.actor(id);
  interface Slot {
    instance?: Instance;
    seen: Set<string>;
  }
  const slots = new Map<string, Slot>();
  const releasing = new Map<string, Promise<void>>();
  const tasks = new Map<string, Promise<void>>();
  const listeners = new Set<() => void>();
  let closed = false,
    notified = false,
    closing: Promise<void> | undefined;
  const active = () => !closed;
  function notify() {
    if (notified) return;
    notified = true;
    queueMicrotask(() => {
      notified = false;
      for (const fn of listeners) {
        try {
          fn();
        } catch (error) {
          options.onError(error);
        }
      }
    });
  }
  function branch(a: StoredActor, leaf?: string | null) {
    if (!a.pi || !a.history) return undefined;
    const tree = history(a.history, a.pi, scope.workspace, leaf);
    if (a.cursor && !tree?.active.has(a.cursor)) throw new Error('Saved branch not active');
    return tree;
  }
  function host() {
    if (closed) throw new Error('Engine closed');
    const p = rootPosition();
    const a = actor(scope.root);
    if (!a) throw new Error('Missing root');
    // New sessions may not have a JSONL until their first assistant message.
    // A non-null saved anchor must always be provable, even before first delivery.
    branch(a, p.leaf);
  }
  function review(id: string, reason: string) {
    db.prepare(
      "UPDATE messages SET state='needs_review',reason=? WHERE id=? AND state IN ('pending','attempted','context')",
    ).run(reason, id);
    notify();
  }
  function evidence(m: Letter) {
    const a = actor(m.to);
    if (!a) throw new Error('Missing recipient');
    if ((m.attemptPi && a.pi !== m.attemptPi) || (m.attemptFile && a.history !== m.attemptFile))
      throw new Error('Attempt history identity changed');
    const leaf =
      m.to === scope.root ? rootPosition().leaf : slots.get(m.to)?.instance?.position?.().leaf;
    const tree = branch(a, leaf);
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
  function diagnose(m: Letter) {
    try {
      return evidence(m);
    } catch (err) {
      return err instanceof Error ? err.message : 'Unreadable history';
    }
  }
  const inbox = (id: string) => journal.inbox(id);
  function release(id: string) {
    const slot = slots.get(id);
    slots.delete(id); // Invalidate tools and callbacks before abort/dispose.
    if (!slot?.instance) return releasing.get(id);
    return retire(id, slot.instance);
  }
  function retire(id: string, instance: Instance) {
    // Retain a rejected fence until process exit: rejection does not prove disposal.
    const p = Promise.resolve()
      .then(() => instance.close())
      .then(() => {
        releasing.delete(id);
        notify();
      });
    releasing.set(id, p);
    return p;
  }
  function controls(id: string, slot?: Slot): Controls {
    function authorize() {
      host();
      if (slot && slots.get(id) !== slot) throw new Error('Expired instance');
      const self = actor(id);
      if (!self || self.stopped) throw new Error('Session stopped');
      return self;
    }
    return {
      spawn(profile, message) {
        authorize();
        const child = randomUUID();
        const trigger = slot?.seen.values().next().value ?? null;
        journal.tx(() => {
          db.prepare('INSERT INTO sessions(id,parent,profile,createdDuring) VALUES(?,?,?,?)').run(
            child,
            id,
            profile ?? null,
            trigger,
          );
          if (message !== undefined) {
            if (!message.trim()) throw new Error('Empty message');
            journal.insert(id, child, message, 'send', trigger);
          }
        });
        if (message !== undefined) wake(child);
        notify();
        return child;
      },
      send: async (to, text) => {
        const self = authorize(),
          target = actor(to);
        if (!target || target.stopped || !(self.parent === to || target.parent === id))
          throw new Error('Not a live parent or direct child');
        if (!text.trim()) throw new Error('Empty message');
        journal.insert(id, to, text, 'send', slot?.seen.values().next().value ?? null);
        notify();
        wake(to);
        await Promise.resolve();
      },
      async stop(child) {
        authorize();
        if (actor(child)?.parent !== id) throw new Error('Not a direct child');
        journal.tx(() => {
          const descendants = db
            .prepare(
              `WITH RECURSIVE descendants(id,stopped) AS (
            SELECT id,stopped FROM sessions WHERE parent=? UNION ALL
            SELECT s.id,s.stopped FROM sessions s JOIN descendants d ON s.parent=d.id
          ) SELECT id,stopped FROM descendants ORDER BY id`,
            )
            .all(child);
          const live = descendants.filter(
            (row) =>
              !row['stopped'] || releasing.has(String(row['id'])) || tasks.has(String(row['id'])),
          );
          if (live.length)
            throw new Error(
              `Stop descendants first: ${live.map((row) => String(row['id'])).join(', ')}`,
            );
          db.prepare('UPDATE sessions SET stopped=1 WHERE id=?').run(child);
          db.prepare(
            `UPDATE messages SET state='abandoned',reason='Recipient stopped' WHERE "to"=? AND state NOT IN ('done','abandoned')`,
          ).run(child);
        });
        notify();
        await release(child);
        await tasks.get(child);
      },
    };
  }
  const next = (id: string) => journal.next(id);
  function settle(a: StoredActor, slot: Slot, body: string | undefined) {
    if (closed || slots.get(a.id) !== slot) return;
    const ids = [...slot.seen];
    slot.seen.clear();
    try {
      host();
      const pos = slot.instance?.position?.();
      if (!pos) throw new Error('Missing Pi position');
      for (const m of inbox(a.id).filter((m) => ids.includes(m.id))) {
        if (evidence(m) !== 'written to context')
          throw new Error('Settlement lacks matching history');
      }
      journal.settle(a, ids, body, pos.leaf);
      notify();
      if (body && a.parent) wake(a.parent);
    } catch (error) {
      for (const id of ids) review(id, 'Settlement not proven');
      options.onError(error);
    }
  }
  async function drain(id: string) {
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
      try {
        host();
        const prior = evidence(m);
        if (prior !== 'not in history' && prior !== 'no JSONL') throw new Error(prior);
        let slot = slots.get(id);
        if (id !== scope.root && !slot) {
          const fresh: Slot = { seen: new Set() };
          slots.set(id, fresh);
          const valid = () => !closed && slots.get(id) === fresh;
          const instance = await options.open(a, controls(id, fresh), {
            observed(key) {
              if (
                valid() &&
                db
                  .prepare(
                    `UPDATE messages SET state='context' WHERE id=? AND "to"=? AND state='attempted'`,
                  )
                  .run(key, id).changes
              ) {
                fresh.seen.add(key);
                notify();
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
                  for (const m of inbox(id).filter(
                    (x) => x.state === 'attempted' || x.state === 'context',
                  ))
                    review(m.id, `Idle without settlement; ${diagnose(m)}`);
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
          db.prepare('UPDATE sessions SET history=?, pi=? WHERE id=?').run(pos.file, pos.pi, id);
        }
        host();
        const pos = id === scope.root ? rootPosition() : slot?.instance?.position?.();
        if (!pos) throw new Error('Missing Pi position');
        db.prepare(
          "UPDATE messages SET state='attempted',anchor=?,attemptFile=?,attemptPi=? WHERE id=?",
        ).run(pos.leaf, pos.file, pos.pi, m.id);
        notify();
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
            `${err instanceof Error ? err.name + ': ' + err.message : 'Delivery failed'}; ${diagnose(m)}`,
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
  function wake(id: string) {
    if (closed || tasks.has(id)) return;
    const task = Promise.resolve()
      .then(() => drain(id))
      .finally(() => {
        tasks.delete(id);
        notify();
        if (!closed && next(id)) wake(id);
      });
    tasks.set(id, task);
    void task.catch((err: unknown) => {
      options.onError(err);
    });
  }
  try {
    host();
    for (const m of journal.letters()) {
      if (m.state === 'attempted' || m.state === 'context')
        review(m.id, `Interrupted; ${diagnose(m)}; completion unknown`);
    }
    const recipients = new Set(
      journal
        .letters()
        .filter((m) => m.state === 'pending')
        .map((m) => m.to),
    );
    for (const id of recipients) if (next(id)) wake(id);
  } catch (err) {
    db.close();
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
    subscribe(fn: () => void) {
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
      db.prepare(
        `UPDATE messages SET state='context' WHERE state='attempted' AND "to"=? AND id=? AND "from"=? AND text=?`,
      ).run(scope.root, message.id, message.from, message.text);
      notify();
    },
    rootSettled(success: boolean) {
      if (closed) return;
      host();
      const a = actor(scope.root);
      if (!a) throw new Error('Missing root');
      const ids: string[] = [];
      for (const m of inbox(a.id).filter((x) => x.state === 'context')) {
        if (evidence(m) === 'written to context') {
          ids.push(m.id);
        } else review(m.id, `Unproven root settlement; ${diagnose(m)}`);
      }
      journal.settle(a, ids, success ? 'root settled' : undefined, rootPosition().leaf);
      notify();
    },
    decide(id: string, choice: 'retry' | 'abandon', reason: string) {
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
        if (reset) db.prepare('UPDATE sessions SET history=NULL,pi=NULL WHERE id=?').run(m.to);
        db.prepare("UPDATE messages SET state='abandoned',reason=? WHERE id=?").run(
          `${m.reason ?? ''}; ${choice}: ${reason}; ${proof}`,
          id,
        );
        return choice === 'retry'
          ? journal.insert(m.from, m.to, m.text, m.kind, m.trigger, id)
          : undefined;
      });
      notify();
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
              db.close();
            });
            throw failed.reason;
          }
          db.close();
        });
      }
      return closing;
    },
  };
}
