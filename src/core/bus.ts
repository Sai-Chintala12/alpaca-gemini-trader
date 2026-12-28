import type { Logger } from 'pino';
import type { Events } from './types.js';

type Handler<K extends keyof Events> = (ev: Events[K]) => void | Promise<void>;

export class Bus {
  private subs: { [K in keyof Events]?: Set<Handler<K>> } = {};
  private inflight = new Set<Promise<void>>();

  constructor(private log: Logger) {}

  on<K extends keyof Events>(type: K, fn: Handler<K>): () => void {
    const set: Set<Handler<K>> = this.subs[type] ?? new Set();
    Object.assign(this.subs, { [type]: set });
    set.add(fn);
    return () => set.delete(fn);
  }

  emit<K extends keyof Events>(type: K, ev: Events[K]): void {
    for (const fn of this.subs[type] ?? []) {
      // a throwing subscriber must not starve the others
      const run: Promise<void> = (async () => fn(ev))()
        .catch((err: unknown) => this.log.error({ err, type, cid: ev.cid }, 'handler failed'))
        .finally(() => this.inflight.delete(run));
      this.inflight.add(run);
    }
  }

  async drain(): Promise<void> {
    while (this.inflight.size) await Promise.all(this.inflight);
  }
}
