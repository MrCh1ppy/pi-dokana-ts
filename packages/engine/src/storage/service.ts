import { createHash, randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sessionId } from '../core/engine.js';
import type { Delivery, MessageId, SessionId } from '../core/engine.js';
import type { HistoryTree } from '../core/history.js';
import { startTiming } from '../core/metrics.js';
import type { TimingSink } from '../core/metrics.js';
import type { Change, Identity, Letter, StoredActor, StoredAcceptance } from '../core/store.js';
import type { Point } from '../core/wire.js';
import { readStableHistory } from '../pi/history.js';
import { Journal } from '../sqlite/journal.js';
import { acquireWriter } from '../sqlite/writer.js';
import type { Completion, DecisionFence, LockOptions, StorageCommands } from './protocol.js';

const hash = (...parts: (string | null)[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const diagnostic = (error: unknown) =>
  error instanceof Error ? error.message : 'Unreadable history';
const inFlight = (m: Letter) => m.state === 'attempted' || m.state === 'context';
const written = 'written to context';
const absent = 'no JSONL';
const missing = 'not in history';

function actorIsLegacyChild(m: Letter, actors: ReadonlyMap<SessionId, StoredActor>) {
  return (
    m.state === 'pending' &&
    m.acceptedLeaf === null &&
    !m.acceptedNew &&
    actors.get(m.to)?.parent != null
  );
}

function isDelivery(value: unknown): value is Delivery {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const m = value as Record<string, unknown>;
  return ['id', 'from', 'to', 'text'].every(
    (key) => Object.hasOwn(m, key) && typeof m[key] === 'string' && !!m[key],
  );
}

function checkPoint(point: unknown): asserts point is Point {
  if (!point || typeof point !== 'object' || Array.isArray(point))
    throw new Error('Invalid Pi position');
  const p = point as Record<string, unknown>;
  for (const key of ['workspace', 'file', 'pi'])
    if (!Object.hasOwn(p, key) || typeof p[key] !== 'string' || !p[key])
      throw new Error('Invalid Pi position identity');
  const { prefix, leaf } = p;
  if (
    !Object.hasOwn(p, 'prefix') ||
    (prefix !== null &&
      (typeof prefix !== 'number' || !Number.isSafeInteger(prefix) || prefix <= 0))
  )
    throw new Error('Invalid Pi history prefix');
  if (!Object.hasOwn(p, 'leaf') || (leaf !== null && (typeof leaf !== 'string' || !leaf)))
    throw new Error('Invalid Pi history leaf');
}

interface View {
  tree?: HistoryTree;
  setupOnly?: boolean;
  confirmed?: { file: string; pi: SessionId; prefix: number };
  leaf: string | null;
}

/** Storage-side, synchronous domain boundary. The worker serializes whole commands. */
export class StorageService implements StorageCommands {
  private release?: () => void;
  private locked?: LockOptions;
  private scope?: Identity;
  private journal?: Journal;
  private recovered = false;
  private closed = false;

  constructor(
    private readonly publish: (event: Change) => void,
    private readonly timing?: TimingSink,
  ) {}

  lock({ state, workspace, file }: LockOptions) {
    if (this.closed || this.release) throw new Error('Storage already locked or closed');
    workspace = realpathSync(workspace);
    file = resolve(file);
    const release = acquireWriter(join(state, `${hash(workspace, file)}.writer`));
    this.release = release;
    this.locked = { state, workspace, file };
  }

  init(identity: Identity, root: Point) {
    const locked = this.locked;
    if (this.closed || !locked || this.journal)
      throw new Error('Storage is not awaiting initialization');
    const { workspace, file } = locked;
    const scope = { ...identity, workspace, file };
    if (realpathSync(identity.workspace) !== workspace || resolve(identity.file) !== file)
      throw new Error('Storage lock identity mismatch');
    const journal = new Journal(
      join(locked.state, `${hash(workspace, scope.root, file, scope.branch)}.sqlite`),
      scope,
      () => null,
      this.publish,
      true,
      (actor) => {
        if (actor.parent !== null || actor.history !== file || actor.pi !== scope.root)
          throw new Error('Saved root identity mismatch');
        const view = this.view(actor, root, false);
        if (scope.branch !== null && !view.tree?.active.has(scope.branch))
          throw new Error('Initial branch not proven');
      },
    );
    this.scope = scope;
    this.journal = journal;
  }

  recover(root: Point) {
    const scope = this.scope,
      db = this.journal;
    if (this.closed || !scope || !db || this.recovered)
      throw new Error('Storage is not awaiting recovery');
    const recipients = db.tx(() => {
      const rootView = this.view(this.actor(db, scope.root), root, false);
      const stopped = startTiming(this.timing, 'storage.history.recover');
      try {
        const actors = new Map(db.actors().map((a) => [a.id, a]));
        const views = new Map<SessionId, View | string>([[scope.root, rootView]]);
        const letters = db.letters();
        for (const m of letters) {
          if (actorIsLegacyChild(m, actors)) {
            db.review(m.id, 'Legacy pending; unknown acceptance branch');
            continue;
          }
          if (!inFlight(m)) continue;
          const actor = actors.get(m.to);
          if (!actor) throw new Error('Missing recipient');
          let view = views.get(m.to);
          if (view === undefined) {
            try {
              view = this.view(actor, undefined, true);
            } catch (error) {
              view = diagnostic(error);
            }
            views.set(m.to, view);
          }
          db.review(
            m.id,
            `Interrupted; ${typeof view === 'string' ? view : this.evidence(m, actor, view)}; completion unknown`,
          );
        }
        const pending = new Set(letters.filter((m) => m.state === 'pending').map((m) => m.to));
        return [...pending].filter((id) => actors.get(id)?.stopped === false && db.next(id));
      } finally {
        stopped();
      }
    });
    this.recovered = true;
    return recipients;
  }

  private ready() {
    if (this.closed || !this.recovered || !this.journal) throw new Error('Storage is not ready');
    return this.journal;
  }

  private actor(db: Journal, id: SessionId, live = false) {
    const actor = db.actor(id);
    if (!actor) throw new Error('Missing session');
    if (live && actor.stopped) throw new Error('Session stopped');
    return actor;
  }

  private workspace() {
    if (!this.locked) throw new Error('Storage is not locked');
    return this.locked.workspace;
  }

  private view(actor: StoredActor, at: Point | undefined, offline: boolean): View {
    const workspace = this.workspace();
    let prefix: number | undefined, leafAt: string | null | undefined;
    if (at !== undefined) {
      checkPoint(at);
      if (
        realpathSync(at.workspace) !== workspace ||
        resolve(at.file) !== at.file ||
        (actor.history && actor.history !== at.file) ||
        (actor.pi && actor.pi !== at.pi)
      )
        throw new Error('Pi history identity mismatch');
      // Explicit null is diagnostic only. NEW preparation persists a header so
      // initialization also requires a live watermark, not an EOF guess.
      if (at.prefix === null) throw new Error('Pi history prefix not confirmed');
      prefix = at.prefix;
      leafAt = at.leaf;
    } else if (!offline) {
      throw new Error('Confirmed Pi position required');
    }
    const file = at?.file ?? actor.history;
    const pi = at?.pi ?? actor.pi;
    if ((file && !pi) || (!file && pi)) throw new Error('Incomplete Pi history identity');
    const end = startTiming(this.timing, 'storage.history.read');
    try {
      const parsed = file ? readStableHistory(file, prefix) : undefined;
      const tree = parsed && pi ? parsed.project(pi, workspace, leafAt) : undefined;
      if (actor.cursor && !tree?.active.has(actor.cursor))
        throw new Error('Saved branch not active');
      const leaf = leafAt === undefined ? (tree?.active.values().next().value ?? null) : leafAt;
      return parsed && tree && file && pi
        ? {
            tree,
            leaf,
            setupOnly: parsed.setupOnly,
            confirmed: { file, pi, prefix: parsed.prefix },
          }
        : { leaf };
    } finally {
      end();
    }
  }

  private evidence(m: Letter, actor: StoredActor, view: View): string {
    const { tree, leaf } = view;
    if (
      (m.attemptPi && actor.pi !== m.attemptPi) ||
      (m.attemptFile && actor.history !== m.attemptFile)
    )
      return 'Attempt history identity changed';
    if (
      (m.acceptedPi && m.acceptedPi !== (view.confirmed?.pi ?? actor.pi)) ||
      (m.acceptedFile && m.acceptedFile !== (view.confirmed?.file ?? actor.history))
    )
      return 'Accepted history identity changed';
    if (
      view.confirmed &&
      m.acceptedPrefix !== undefined &&
      view.confirmed.prefix < m.acceptedPrefix
    )
      return 'Accepted history prefix shrank';
    if (m.acceptedLeaf === null && !m.acceptedNew && actor.parent === null)
      return 'unknown acceptance branch';
    if (m.acceptedNew && (actor.parent === null || (tree ? !tree.linear : leaf !== null)))
      return 'unproven NEW-init branch';
    for (const anchor of [m.acceptedLeaf, m.anchor]) {
      if (anchor === null) continue;
      if (anchor === '') {
        if (tree ? !tree.linear : leaf !== null) return 'unproven initial branch';
      } else if (!(tree ? tree.active.has(anchor) : leaf === anchor)) {
        return 'wrong or unproven accepted/attempt branch';
      }
    }
    return tree?.evidence(m, m.anchor) ?? absent;
  }

  private acceptance(actor: StoredActor, at?: Point): StoredAcceptance {
    if (at === undefined && actor.unboundNew && !actor.history && !actor.pi)
      return { acceptedLeaf: null, acceptedNew: true };
    if (at === undefined && actor.parent === null)
      throw new Error('Root acceptance point required');
    if (at !== undefined && !actor.pi) throw new Error('Recipient history not bound');
    const view = this.view(actor, at, at === undefined);
    return this.verifiedAcceptance(view);
  }

  private verifiedAcceptance(view: View): StoredAcceptance {
    if (!view.tree || !view.confirmed) throw new Error('Acceptance history not proven');
    if (view.leaf === null && !view.tree.linear)
      throw new Error('Unproven empty acceptance branch');
    return {
      acceptedLeaf: view.leaf ?? '',
      acceptedFile: view.confirmed.file,
      acceptedPi: view.confirmed.pi,
      acceptedPrefix: view.confirmed.prefix,
    };
  }

  snapshot() {
    const db = this.ready();
    return { sessions: db.actors(), messages: db.letters() };
  }

  spawn(from: SessionId, profile?: string, text?: string, trigger: MessageId | null = null) {
    const db = this.ready();
    return db.tx(() => {
      this.actor(db, from, true);
      if (text !== undefined && !text.trim()) throw new Error('Empty message');
      const child = sessionId(randomUUID());
      db.create(child, from, profile ?? null, trigger);
      if (text !== undefined)
        db.insert(from, child, text, 'send', trigger, null, {
          acceptedLeaf: null,
          acceptedNew: true,
        });
      return child;
    });
  }

  send(
    from: SessionId,
    to: SessionId,
    text: string,
    trigger: MessageId | null = null,
    accepted?: Point,
  ) {
    const db = this.ready();
    return db.tx(() => {
      const sender = this.actor(db, from, true),
        recipient = this.actor(db, to, true);
      if (!(sender.parent === to || recipient.parent === from))
        throw new Error('Not a live parent or direct child');
      if (!text.trim()) throw new Error('Empty message');
      const proof = this.acceptance(recipient, accepted);
      return db.insert(from, to, text, 'send', trigger, null, proof);
    });
  }

  stop(from: SessionId, child: SessionId, fenced: readonly SessionId[]) {
    const db = this.ready();
    db.tx(() => {
      this.actor(db, from, true);
      if (this.actor(db, child).parent !== from) throw new Error('Not a direct child');
      const live = db.descendants(child).filter((a) => !a.stopped || fenced.includes(a.id));
      if (live.length)
        throw new Error(`Stop descendants first: ${live.map((a) => a.id).join(', ')}`);
      db.stop(child);
    });
  }

  next(to: SessionId) {
    const db = this.ready(),
      actor = db.actor(to);
    if (!actor || actor.stopped) return;
    const message = db.next(to);
    return message && { actor, message };
  }

  private boundView(actor: StoredActor, at: Point) {
    if (!actor.pi && !actor.unboundNew)
      throw new Error('History does not have NEW initialization evidence');
    const view = this.view(actor, at, false);
    if (!view.tree) throw new Error('Binding has no confirmed history prefix');
    if (!actor.pi && (!view.setupOnly || !view.tree.linear))
      throw new Error('NEW history is not initial');
    return view;
  }

  bind(id: SessionId, at: Point) {
    const db = this.ready();
    db.tx(() => {
      const actor = this.actor(db, id, true);
      this.boundView(actor, at);
      if (!actor.pi) db.saveHistory(id, at);
    });
  }

  attempt(id: MessageId, at: Point): Delivery {
    const db = this.ready();
    return db.tx(() => {
      const m = db.letter(id);
      if (!m || db.next(m.to)?.id !== id) throw new Error('Message is not next for admission');
      const actor = this.actor(db, m.to, true);
      if (m.acceptedLeaf === null && !m.acceptedNew) throw new Error('unknown acceptance branch');
      const view = this.boundView(actor, at);
      const proof = this.evidence(m, actor, view);
      if (proof !== missing) throw new Error(proof);
      if (!actor.pi) db.saveHistory(actor.id, at);
      db.attempt(m, at);
      return { id, from: m.from, to: m.to, text: m.text };
    });
  }

  observe(to: SessionId, message: Delivery) {
    if (!isDelivery(message) || message.to !== to) return false;
    const db = this.ready();
    return db.tx(() => db.observe(message.id, to, message));
  }

  settle(
    to: SessionId,
    at: Point,
    ids: readonly MessageId[],
    completion: Completion,
    targetPoint?: Point,
  ) {
    const db = this.ready();
    return db.tx(() => {
      const actor = this.actor(db, to, true);
      const { mode, outcome, body, target } = completion;
      if (!['context', 'result'].includes(mode)) throw new Error('Invalid settlement mode');
      if (!['success', 'failed', 'cancelled'].includes(outcome))
        throw new Error('Invalid settlement outcome');
      if (mode === 'result' && target !== actor.parent)
        throw new Error('Result target must be the parent');
      const settled = new Set(ids);
      const rows = db.inbox(to).filter((m) => settled.has(m.id) && m.state === 'context');
      if (!rows.length) return;
      const timing = startTiming(this.timing, 'storage.history.settle');
      try {
        let view: View;
        try {
          view = this.view(actor, at, false);
        } catch (error) {
          for (const m of rows) db.review(m.id, `Settlement not proven; ${diagnostic(error)}`);
          return;
        }
        const proofs = rows.map((m) => [m, this.evidence(m, actor, view)] as const);
        if (
          mode === 'result' &&
          (proofs.some(([, p]) => p !== written) || rows.length !== settled.size)
        ) {
          for (const [m, proof] of proofs) db.review(m.id, `Settlement input not proven; ${proof}`);
          return;
        }
        const proven: MessageId[] = [];
        for (const [m, proof] of proofs) {
          if (proof === written) proven.push(m.id);
          else db.review(m.id, `Unproven context settlement; ${proof}`);
        }
        if (!proven.length) return;
        if (mode === 'context') {
          db.complete(actor, proven, at.leaf, null);
          return;
        }
        if (outcome !== 'success' || !body?.trim()) {
          db.complete(actor, proven, at.leaf, `No successful settlement (${outcome})`);
          return;
        }
        if (!target) throw new Error('Missing result target');
        let proof: StoredAcceptance;
        try {
          proof = this.acceptance(this.actor(db, target, true), targetPoint);
        } catch (error) {
          for (const id of proven)
            db.review(id, `Result acceptance not proven; ${diagnostic(error)}`);
          return;
        }
        db.complete(actor, proven, at.leaf, null, { to: target, body, ...proof });
        return target;
      } finally {
        timing();
      }
    });
  }

  interrupt(to: SessionId, reason: string, at?: Point, pending?: MessageId) {
    const db = this.ready();
    db.tx(() => {
      const actor = this.actor(db, to);
      const rows = db
        .inbox(to)
        .filter((m) => inFlight(m) || (m.id === pending && m.state === 'pending'));
      if (!rows.length) return;
      let view: View | string;
      try {
        view = this.view(actor, at, false);
      } catch (error) {
        view = diagnostic(error);
      }
      for (const m of rows)
        db.review(
          m.id,
          `${reason}; ${typeof view === 'string' ? view : this.evidence(m, actor, view)}; completion unknown`,
        );
    });
  }

  decide(
    id: MessageId,
    choice: 'retry' | 'abandon',
    reason: string,
    fence: DecisionFence,
    at?: Point,
  ) {
    const db = this.ready();
    return db.tx(() => {
      if (!['retry', 'abandon'].includes(choice)) throw new Error('Invalid decision');
      if (!reason.trim()) throw new Error('Decision reason required');
      const m = db.letter(id);
      if (m?.state !== 'needs_review') throw new Error('Message is not awaiting review');
      const actor = this.actor(db, m.to);
      if (fence.busy) throw new Error('Recipient is busy');
      const root = actor.parent === null;
      if (choice === 'retry' && root && !fence.rootIdle)
        throw new Error('Root idle fence required');
      let proof: string;
      let view: View | undefined;
      try {
        view = this.view(actor, at, !root);
        proof = this.evidence(m, actor, view);
      } catch (error) {
        proof = diagnostic(error);
      }
      if (choice === 'abandon') {
        db.abandon(m, `${m.reason ?? ''}; abandon: ${reason}; ${proof}`);
        return { recipient: m.to };
      }
      if (actor.stopped || (proof !== absent && proof !== missing && proof !== written))
        throw new Error(`Unsafe retry: ${proof}`);
      // Legacy child diagnostics can describe surviving context, but only a
      // matching physical attempt plus actual readable history authorizes retry.
      if (!root && m.acceptedLeaf === null && !m.acceptedNew) {
        if (!m.attemptFile || !m.attemptPi || !view?.tree)
          throw new Error('Unsafe retry: legacy child has no verified historical attempt');
        if (m.anchor === null && !view.tree.linear)
          throw new Error('Unsafe retry: unproven initial branch for legacy attempt');
      }
      let acceptance: StoredAcceptance;
      if (proof === absent && !root) {
        if (actor.cursor || db.inbox(m.to).some((x) => x.state === 'done'))
          throw new Error('Previously committed history missing');
        db.saveHistory(m.to, null);
        db.markNew(m.to);
        acceptance = { acceptedLeaf: null, acceptedNew: true };
      } else if (view?.tree) {
        acceptance = this.verifiedAcceptance(view);
      } else {
        throw new Error('Unsafe retry: no surviving acceptance history');
      }
      db.abandon(m, `${m.reason ?? ''}; retry: ${reason}; ${proof}`);
      const replacement = db.insert(m.from, m.to, m.text, m.kind, m.trigger, id, acceptance);
      return { recipient: m.to, replacement };
    });
  }

  closeJournal() {
    if (this.journal) {
      this.journal.close();
      delete this.journal;
    }
  }

  close() {
    if (this.closed) return;
    // Do not release the outer writer fence until journal close has succeeded.
    this.closeJournal();
    this.release?.();
    delete this.release;
    this.closed = true;
  }
}
