import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { loadConfig } from "../src/config.js";
import { normalizeTrack } from "../src/normalize.js";
import { PrimaryFallbackProvider } from "../src/providers/primary-fallback.js";

const FLAC = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0]);
const stream = (name: string) => ({ url: `https://cdn.example/${name}.flac`, format: "flac", codec: "flac" });
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const item = (source: string, id = source + ":1") => ({ source, id, title: "Halo", artist: "Beyoncé", duration: 200 });
const upstream = (sources: string[]) => {
  const [first, ...rest] = sources.map(source => item(source));
  return "primary1_" + Buffer.from(JSON.stringify({ ...first, fallbacks: rest })).toString("base64url");
};
const sourceOf = (id: string) => JSON.parse(Buffer.from(id.slice(9), "base64url").toString()).source;

/** Runs a playback whose sources answer after a delay with a stream, or null for "no FLAC". */
async function play(plan: Record<string, { after: number; ok: boolean }>, quality: "LOSSLESS" | "LOW" = "LOSSLESS") {
  const provider = new PrimaryFallbackProvider(loadConfig({}));
  const calls: string[] = [];
  for (const [source, { after, ok }] of Object.entries(plan))
    (provider as any)[source] = { getStream: async () => { calls.push(source); await wait(after); return ok ? stream(source) : null; } };
  const started = Date.now();
  const result = await provider.getStreamWithFallback(upstream(Object.keys(plan)), quality, "auto");
  return { source: result && sourceOf(result.upstreamId), calls, ms: Date.now() - started };
}

test("a source that answers in time is the only one asked", async () => {
  assert.deepEqual((await play({ muzo: { after: 50, ok: true }, kuwo: { after: 0, ok: true } })).calls, ["muzo"]);
});

test("a silent source is overtaken by the same recording from the next one", async () => {
  const result = await play({ muzo: { after: 5000, ok: true }, kuwo: { after: 50, ok: true } });
  assert.equal(result.source, "kuwo");
  assert.ok(result.ms < 3000, String(result.ms));
});

test("a slow selected source still wins when it answers first", async () => {
  const result = await play({ muzo: { after: 1700, ok: true }, kuwo: { after: 1000, ok: true } });
  assert.deepEqual([result.source, result.calls], ["muzo", ["muzo", "kuwo"]]);
});

test("Muzo is never asked as a precaution, only after the earlier sources failed", async () => {
  const slow = await play({ kuwo: { after: 1800, ok: true }, muzo: { after: 0, ok: true } });
  assert.deepEqual([slow.source, slow.calls], ["kuwo", ["kuwo"]]);
  const failed = await play({ kuwo: { after: 1800, ok: false }, muzo: { after: 0, ok: true } });
  assert.deepEqual([failed.source, failed.calls], ["muzo", ["kuwo", "muzo"]]);
});

test("low quality requests keep strict source order, and total failure ends", async () => {
  assert.equal((await play({ muzo: { after: 1700, ok: true }, kuwo: { after: 0, ok: true } }, "LOW")).source, "muzo");
  const none = await play({ muzo: { after: 0, ok: false }, kuwo: { after: 0, ok: false }, joox: { after: 0, ok: false } });
  assert.deepEqual([none.source, none.calls], [null, ["muzo", "kuwo", "joox"]]);
});

type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;
async function withFetch(handler: Handler, run: () => Promise<void>) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => handler(new URL(String(input)), init)) as typeof fetch;
  try { await run(); } finally { globalThis.fetch = original; }
}
const emptyCatalogs = (url: URL): Response => {
  if (url.hostname === "mobiles.kugou.com") return Response.json({ status: 1, data: { info: [] } });
  if (url.hostname === "search.kuwo.cn") return Response.json({ abslist: [] });
  if (url.hostname === "music.163.com") return Response.json({ result: { songs: [] } });
  if (url.hostname === "music-api.gdstudio.xyz") return Response.json([]);
  throw new Error("unexpected " + url);
};
const muzoId = () => normalizeTrack({ upstreamId: "primary1_" + Buffer.from(JSON.stringify(
  item("muzo", "muzo:abcdefghijk"))).toString("base64url"), title: "x" }).id;

test("JOOX covers do not hold back the search result", async () => {
  await withFetch((url, init) => {
    if (url.hostname === "data.kouzu.in") return Response.json({ sections: [{ items: [
      { type: "song", videoId: "abcdefghijk", title: "Halo", artists: [{ name: "Beyoncé" }], durationSeconds: 200 }] }] });
    if (url.searchParams.get("types") === "search")
      return Response.json([{ id: "1", name: "Halo", artist: ["Beyoncé"], pic_id: "p", play_duration: 200 }]);
    if (url.searchParams.get("types") === "pic") return new Promise((_resolve, reject) =>
      init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    return emptyCatalogs(url);
  }, async () => {
    const started = Date.now();
    const { tracks } = await (await worker.fetch(new Request("https://x.example/search?q=Halo"), { MUZO_API_KEY: "covers" })).json() as { tracks: any[] };
    assert.deepEqual(tracks.map(track => track.provider), ["Muzo", "JOOX"]);
    assert.ok(Date.now() - started < 1500);
  });
});

test("simultaneous identical requests spend one Muzo credit each for search and playback", async () => {
  const env = { MUZO_API_KEY: "twins" };
  let searches = 0, lookups = 0;
  await withFetch(async url => {
    await wait(20);
    if (url.pathname.endsWith("/ytm/search")) {
      searches++;
      return Response.json({ sections: [{ items: [{ type: "song", videoId: "abcdefghijk", title: "Halo", artists: [{ name: "Beyoncé" }] }] }] });
    }
    if (url.pathname.endsWith("/stream/lossless")) { lookups++; return Response.json({ format: "flac", url: "https://cdn.example/a.flac" }); }
    if (url.hostname === "cdn.example") return new Response(FLAC, { status: 206 });
    return emptyCatalogs(url);
  }, async () => {
    const twice = async (path: string) => Promise.all([0, 1].map(async () => (await worker.fetch(new Request("https://x.example" + path), env)).json()));
    const [a, b] = await twice("/search?q=Halo") as any[];
    assert.equal(a.tracks.length, 1);
    assert.deepEqual(a, b);
    const played = await twice("/stream/" + muzoId()) as any[];
    assert.ok(played.every(result => result.format === "flac"));
    assert.deepEqual([searches, lookups], [1, 1]);
  });
});

test("another Worker instance reuses results, but probes a stored link and renews a dead one", async () => {
  const entries = new Map<string, string>();
  const writes: Promise<unknown>[] = [];
  const context = { waitUntil: (promise: Promise<unknown>) => { writes.push(promise); } };
  (globalThis as any).caches = { default: {
    match: async (key: string) => entries.has(key) ? new Response(entries.get(key)) : undefined,
    put: async (key: string, value: Response) => { entries.set(key, await value.text()); },
  } };
  let lookups = 0, searches = 0, dead = "";
  try {
    await withFetch(url => {
      if (url.pathname.endsWith("/ytm/search")) {
        searches++;
        return Response.json({ sections: [{ items: [{ type: "song", videoId: "abcdefghijk", title: "Halo", artists: [{ name: "Beyoncé" }] }] }] });
      }
      if (url.pathname.endsWith("/stream/lossless")) return Response.json({ format: "flac", url: `https://cdn.example/${++lookups}.flac` });
      if (url.hostname === "cdn.example") return url.pathname === dead ? new Response("gone", { status: 403 }) : new Response(FLAC, { status: 206 });
      return emptyCatalogs(url);
    }, async () => {
      // A different configuration rebuilds all providers, like a new instance does.
      const visit = async (path: string, instance: string) => {
        const response = await worker.fetch(new Request("https://x.example" + path), { MUZO_API_KEY: instance }, context);
        await Promise.all(writes);
        return response.json() as any;
      };
      const first = await visit("/search?q=Halo", "one");
      assert.deepEqual(await visit("/search?q=Halo", "two"), first);
      assert.equal(searches, 1);
      await visit("/stream/" + muzoId(), "three");
      assert.equal((await visit("/stream/" + muzoId(), "four")).format, "flac");
      assert.equal(lookups, 1);
      dead = "/1.flac";
      assert.equal((await visit("/stream/" + muzoId(), "five")).format, "flac");
      assert.equal(lookups, 2);
    });
  } finally { delete (globalThis as any).caches; }
});
