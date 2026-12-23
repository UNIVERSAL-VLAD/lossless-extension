import { AsyncLocalStorage } from "node:async_hooks";

/** The part of the Workers execution context this addon needs. */
export interface ExecutionContextLike { waitUntil(promise: Promise<unknown>): void; }
interface RequestContext { origin: string; version: string; execution?: ExecutionContextLike; }

const storage = new AsyncLocalStorage<RequestContext>();

export function runInRequest<T>(context: RequestContext, run: () => Promise<T>): Promise<T> {
  return storage.run(context, run);
}

export function requestContext(): RequestContext | undefined {
  return storage.getStore();
}

/** Let work finish after the response is sent or the player disconnects. */
export function keepAlive(work: Promise<unknown>): void {
  storage.getStore()?.execution?.waitUntil(work.catch(() => undefined));
}
