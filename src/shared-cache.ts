import { createHash } from "node:crypto";
import { keepAlive, requestContext } from "./request-context.js";

/**
 * Values kept in the data center's cache. Worker memory is lost whenever
 * Cloudflare starts another instance, so on its own it rarely helps a listener
 * who returns to a song. This is only an optimization: every failure is a miss.
 */
type CacheStore = { match(key: string): Promise<Response | undefined>; put(key: string, value: Response): Promise<void> };

function store(): CacheStore | undefined {
  return (globalThis as { caches?: { default?: CacheStore } }).caches?.default;
}

function cacheUrl(key: string): string | undefined {
  const context = requestContext();
  // The version keeps results computed by older code out of a new deployment.
  return context && `${context.origin}/__cache/${context.version}/${createHash("sha256").update(key).digest("hex")}`;
}

export async function readShared<T>(key: string): Promise<T | undefined> {
  const url = cacheUrl(key), cache = store();
  if (!url || !cache) return undefined;
  try {
    const hit = await cache.match(url);
    return hit ? await hit.json() as T : undefined;
  } catch { return undefined; }
}

export function writeShared(key: string, value: unknown, ttlMs: number): void {
  const url = cacheUrl(key), cache = store();
  if (!url || !cache) return;
  keepAlive((async () => cache.put(url, Response.json(value, {
    headers: { "Cache-Control": `public, max-age=${Math.floor(ttlMs / 1000)}` },
  })))());
}
