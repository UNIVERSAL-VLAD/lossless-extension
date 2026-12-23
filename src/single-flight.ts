import { keepAlive } from "./request-context.js";

/**
 * Echo often sends the same request twice within milliseconds. Identical
 * requests share one run, which also spends one Muzo credit instead of two.
 * Only plain data may be returned: Workers forbid sharing streams or responses.
 */
export class SingleFlight<V> {
  private readonly running = new Map<string, Promise<V>>();

  /** A shared run normally ends well before this; past it, do the work here. */
  constructor(private readonly maxWaitMs = 8000) {}

  has(key: string): boolean { return this.running.has(key); }

  async run(key: string, work: () => Promise<V>): Promise<V> {
    const shared = this.running.get(key);
    if (shared) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), this.maxWaitMs); });
      try {
        const result = await Promise.race([shared.then(value => ({ value })), expired]);
        if (result) return result.value;
      } finally { clearTimeout(timer); }
      if (this.running.get(key) === shared) this.running.delete(key);
    }
    const own = work();
    this.running.set(key, own);
    // The first caller may disconnect while others still wait for its result.
    keepAlive(own);
    try { return await own; } finally { if (this.running.get(key) === own) this.running.delete(key); }
  }
}
