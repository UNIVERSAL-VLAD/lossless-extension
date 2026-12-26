/** One way to turn a catalog ID into a playable stream. It must stop when the signal aborts. */
export type Attempt<T> = (signal: AbortSignal) => Promise<T>;

/**
 * Runs the first group of resolvers, and the next one only when all of them
 * failed or stayed silent for `patienceMs`. The first result cancels the rest.
 *
 * A Worker request may hold six connections at a time. Asking a dozen mirrors
 * at once makes the good ones, and the searches still running, wait in line.
 */
export async function raceInStages<T>(groups: Array<Array<Attempt<T>>>, patienceMs: number, deadlineMs: number): Promise<T> {
  const stop = new AbortController();
  const waiting: Array<ReturnType<typeof setTimeout>> = [];
  const pause = (ms: number) => new Promise<void>(resolve => { waiting.push(setTimeout(resolve, ms)); });
  const started: Array<Promise<T>> = [];
  const race = async (): Promise<T> => {
    for (const [index, group] of groups.entries()) {
      started.push(...group.map(attempt => attempt(stop.signal)));
      for (const attempt of started) attempt.catch(() => undefined);
      const winner = Promise.any(started).then(value => ({ value }), () => undefined);
      const result = await (index < groups.length - 1 ? Promise.race([winner, pause(patienceMs)]) : winner);
      if (result) return result.value;
    }
    throw new Error('ALL_RESOLVERS_FAILED');
  };
  try {
    return await Promise.race([race(), pause(deadlineMs).then((): never => { throw new Error('RESOLVERS_TIMED_OUT'); })]);
  } finally {
    for (const timer of waiting) clearTimeout(timer);
    stop.abort();
  }
}
