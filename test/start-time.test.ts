import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { loadConfig } from "../src/config.js";
import { runInRequest } from "../src/request-context.js";
import { MuzoProvider } from "../src/providers/muzo.js";
import { PrimaryFallbackProvider } from "../src/providers/primary-fallback.js";

// Everything here runs against mocked catalogs. An unknown address answers 404.
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const request = (path: string) => new Request(new URL(path, "https://x.example"), { headers: { "User-Agent": "okhttp/5.5.1" } });

/** Kuwo and Kugou list the song but cannot deliver it. Only Muzo, which answers late, has the FLAC. */
function onlyMuzoPlays(muzoSearchMs: number, muzoHasFlac = true) {
  const counts = { muzoSearch: 0, muzoLookup: 0 };
  const handler = async (url: URL): Promise<Response> => {
    if (url.pathname.endsWith("/ytm/search")) {
      counts.muzoSearch++;
      await wait(muzoSearchMs);
      return Response.json({ sections: [{ items: [{ type: "song", videoId: "abcdefghijk", title: "Halo", artists: [{ name: "Beyoncé" }], durationSeconds: 200 }] }] });
    }
    if (url.pathname.endsWith("/stream/lossless")) {
      counts.muzoLookup++;
      return muzoHasFlac ? Response.json({ format: "flac", url: "https://cdn.example/a.flac" }) : new Response("", { status: 404 });
    }
    if (url.hostname === "cdn.example") return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0]), { status: 206 });
    if (url.hostname === "search.kuwo.cn")
      return Response.json({ abslist: [{ MUSICRID: "MUSIC_1", SONGNAME: "Halo", ARTIST: "Beyoncé", DURATION: "200", FORMATS: "FLAC" }] });
    if (url.hostname === "mobiles.kugou.com") return Response.json({ status: 1, data: { info: [
      { hash: "a".repeat(32), sqhash: "b".repeat(32), songname: "Halo", singername: "Beyoncé", duration: 200, sqfilesize: 1 }] } });
    if (url.hostname === "music.163.com") return Response.json({ result: { songs: [] } });
    return new Response("", { status: 404 });
  };
  return { counts, handler };
}

async function mocked(handler: (url: URL) => Promise<Response>, run: (visit: (path: string, instance: string) => Promise<any>) => Promise<void>) {
  const original = globalThis.fetch;
  const entries = new Map<string, string>();
  globalThis.fetch = (async (input: RequestInfo | URL) => handler(new URL(String(input)))) as typeof fetch;
  (globalThis as any).caches = { default: {
    match: async (key: string) => entries.has(key) ? new Response(entries.get(key)) : undefined,
    put: async (key: string, value: Response) => { entries.set(key, await value.text()); },
  } };
  const context = { waitUntil: () => undefined };
  // A different configuration rebuilds all providers, like a new Worker instance does.
  try { await run(async (path, instance) => (await worker.fetch(request(path), { MUZO_API_KEY: instance }, context)).json()); }
  finally { globalThis.fetch = original; delete (globalThis as any).caches; }
}

for (const [where, first, second] of [["the same instance", "late-a", "late-a"], ["another instance", "late-b", "late-c"]] as const) {
  test(`a song only Muzo can deliver still plays after an early answer, on ${where}`, async () => {
    const song = onlyMuzoPlays(900);
    await mocked(song.handler, async visit => {
      const began = Date.now();
      const { tracks } = await visit("/search?q=Halo%20Beyonce", first);
      assert.ok(Date.now() - began < 500, "Echo does not wait for Muzo");
      assert.ok(tracks.every((track: any) => track.provider !== "Muzo"));
      const played = await visit("/stream/" + tracks[0].id, second);
      assert.equal(played.format, "flac");
      assert.deepEqual(song.counts, { muzoSearch: 1, muzoLookup: 1 });
    });
  });
}

test("a song Muzo has no FLAC for costs one lookup, on every instance", async () => {
  const song = onlyMuzoPlays(0, false);
  await mocked(song.handler, async visit => {
    await visit("/search?q=Halo%20Beyonce", "missing-a");
    await wait(50);
    const { tracks } = await visit("/search?q=Halo%20Beyonce", "missing-a");
    const muzo = tracks.find((track: any) => track.provider === "Muzo");
    for (const instance of ["missing-a", "missing-a", "missing-b"])
      assert.equal((await visit("/stream/" + muzo.id, instance)).code, "REQUEST_FAILED");
    assert.equal(song.counts.muzoLookup, 1);
  });
});

test("a playback without any answer ends before Echo gives up on it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const provider = new PrimaryFallbackProvider(loadConfig({}));
  for (const source of ["kuwo", "kugou"]) (provider as any)[source] = { getStream: () => new Promise(() => undefined) };
  const item = (source: string) => ({ source, id: source + ":1", title: "Halo", artist: "Beyoncé", duration: 200 });
  const id = "primary1_" + Buffer.from(JSON.stringify({ ...item("kuwo"), fallbacks: [item("kugou")] })).toString("base64url");
  let result: unknown = "waiting";
  provider.getStreamWithFallback(id, "LOSSLESS", "auto").then(value => { result = value; });
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(8900);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result, "waiting");
  t.mock.timers.tick(200);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result, null);
});

test("a copy that another instance is still preparing plays as soon as it is ready", async () => {
  const stream = { url: "https://cdn.example/kuwo.flac", format: "flac", codec: "flac" };
  const id = "primary1_" + Buffer.from(JSON.stringify({ source: "kuwo", id: "kuwo:1", title: "Halo", artist: "Beyoncé", duration: 200, fallbacks: [] })).toString("base64url");
  const instance = (ms: number) => {
    const provider = new PrimaryFallbackProvider(loadConfig({}));
    (provider as any).kuwo = { getStream: async () => { await wait(ms); return stream; } };
    return provider;
  };
  await mocked(async () => new Response("", { status: 404 }), async () => {
    const context = { origin: "https://x.example", version: "test", execution: { waitUntil: () => undefined } };
    await runInRequest(context, async () => {
      instance(500).prepare(id);
      const began = Date.now();
      const played = await instance(3000).getStreamWithFallback(id, "LOSSLESS", "auto");
      assert.equal(played?.stream.url, stream.url);
      assert.ok(Date.now() - began < 1200, String(Date.now() - began));
    });
  });
});

test("a Muzo outage rests on every instance and Muzo returns by itself", async t => {
  const song = onlyMuzoPlays(0);
  let asked = 0, down: "error" | "page" | undefined = "error";
  await mocked(async url => {
    if (url.hostname !== "data.kouzu.in") return song.handler(url);
    asked++;
    if (down === "error") return new Response("", { status: 503 });
    if (down === "page") return new Response("<h1>We were attacked</h1>");
    return song.handler(url);
  }, async () => {
    const context = { origin: "https://x.example", version: "test", execution: { waitUntil: () => undefined } };
    const muzo = () => new MuzoProvider("key");
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    await runInRequest(context, async () => {
      const search = (provider = muzo()) => provider.search("Halo Beyonce", "LOSSLESS", "auto");
      await assert.rejects(search(), /HTTP_503/);
      await wait(20);
      await assert.rejects(search(), /HTTP_503/, "one failure may be a hiccup");
      await wait(20);
      await assert.rejects(search(), /MUZO_PAUSED/);
      assert.equal(await muzo().getStream("muzo:abcdefghijk", "LOSSLESS", "auto"), null);
      assert.equal(asked, 2, "nobody asks during the pause");
      down = "page";
      t.mock.timers.tick(121_000);
      await assert.rejects(search(), /INVALID_RESPONSE/);
      await wait(20);
      t.mock.timers.tick(121_000);
      await assert.rejects(search(), /MUZO_PAUSED/, "a further failure rests longer");
      down = undefined;
      t.mock.timers.tick(121_000);
      const provider = muzo();
      assert.equal((await search(provider)).length, 1);
      assert.equal((await provider.getStream("muzo:abcdefghijk", "LOSSLESS", "auto"))?.format, "flac");
    });
  });
});
