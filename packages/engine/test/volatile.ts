import { randomUUID } from 'node:crypto';

export interface Actor {
  profile?: string;
  id: string;
  parent: string;
  history?: string;
  stopped: boolean;
}

/** Single engine owner. Records contain no SDK objects or process-local tokens. */
export interface ActorStore {
  get(id: string): Actor | undefined;
  set(id: string, actor: Actor): void;
  enqueue(message: Delivery): void;
  observed(to: string, messageId: string): void;
}

export interface Delivery { id: string; to: string; from: string; text: string }

class MemoryStore extends Map<string, Actor> implements ActorStore {
  private readonly pending = new Map<string, Delivery>();
  enqueue(message: Delivery) { this.pending.set(message.id, message); }
  observed(to: string, id: string) { if (this.pending.get(id)?.to === to) this.pending.delete(id); }
}

export interface Controls {
  spawn(profile?: string, message?: string): string;
  send(to: string, text: string): Promise<void>;
  stop(child: string): Promise<void>;
}

export interface Instance {
  position?(): {workspace: string; file: string; pi: string; leaf: string | null};
  history: string;
  idle(): boolean;
  /** Admission only, never wait for model completion here. */
  submit(message: Delivery): Promise<void>;
  close(): Promise<void>;
}

export type OpenInstance = (actor: Actor, controls: Controls, events: {
  settled(body: string | undefined): void;
  observed(messageId: string): void;
  idle(): void;
  error(error: unknown): void;
}) => Promise<Instance>;

export function createEngine(root: string, receive: (from: string, text: string) => void | Promise<void>,
  open: OpenInstance, onError: (id: string, error: unknown) => void, store: ActorStore = new MemoryStore()): Controls {
  const live = new Map<string, { token: symbol; instance?: Instance }>();
  const locks = new Map<string, Promise<void>>();

  function serial<T>(id: string, action: () => T | Promise<T>) {
    const run = (locks.get(id) ?? Promise.resolve()).then(action);
    const lock = run.then(() => undefined, () => undefined); // Only the caller observes the result.
    locks.set(id, lock);
    void lock.then(() => { if (locks.get(id) === lock) locks.delete(id); });
    return run;
  }

  function bind(id: string, token?: symbol): Controls {
    function current() {
      if (id !== root && live.get(id)?.token !== token) throw new Error('Expired instance');
    }
    function child(to: string) {
      const record = store.get(to);
      if (record?.parent !== id || record.stopped) throw new Error('Not an active direct child');
      return record;
    }
    return {
      spawn(profile, message) {
        current();
        const key = randomUUID();
        store.set(key, { id: key, parent: id, stopped: false, ...(profile ? {profile} : {}) });
        if (message) void deliver(key,id,message,current).catch((err: unknown) => { onError(key,err); });
        return key;
      },
      async send(to, text) {
        current();
        if (!text.trim()) throw new Error('Empty message');
        if (id !== root && store.get(id)?.parent === to) {
          if (to === root) await receive(id, text);
          else await deliver(to, id, text, current);
          return;
        }
        child(to);
        await deliver(to, id, text, current);
      },
      async stop(to) {
        current();
        child(to);
        const retired = await serial(to, () => {
          current();
          store.set(to, { ...child(to), stopped: true });
          const instance = live.get(to)?.instance;
          live.delete(to);
          return instance;
        });
        await retired?.close(); // Aborting can wait on in-flight tools; never hold the inbox lock here.
      },
    };
  }

  function deliver(to: string, from: string, text: string, authorize?: () => void) {
    return serial(to, async () => {
      authorize?.();
      const actor = store.get(to);
      if (!actor || actor.stopped) throw new Error('Recipient stopped');
      const message = { id: randomUUID(), from, to, text };
      store.enqueue(message);
      let instance = live.get(to)?.instance;
      if (!instance) {
        const token = Symbol(to);
        const valid = () => live.get(to)?.token === token;
        live.set(to, { token });
        try {
          instance = await open(actor, bind(to, token), {
            observed(messageId) { if (valid()) store.observed(to, messageId); },
            settled(body) {
              if (!valid() || !body) return;
              const sent = actor.parent === root ? Promise.resolve().then(() => receive(to, body)) : deliver(actor.parent, to, body);
              void sent.catch((error: unknown) => { onError(to, error); });
            },
            idle() {
              void serial(to, async () => {
                if (!valid() || !instance?.idle()) return;
                live.delete(to);
                await instance.close();
              }).catch((error: unknown) => { onError(to, error); });
            },
            error(error) { if (valid()) onError(to, error); },
          });
          store.set(to, { ...actor, history: instance.history });
          live.set(to, { token, instance });
        } catch (error) {
          live.delete(to);
          await instance?.close();
          throw error;
        }
      }
      await instance.submit(message);
    });
  }
  return bind(root);
}
