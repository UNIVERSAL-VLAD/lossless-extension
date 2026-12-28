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
  (provider as any).netease = { search: async () => [] };
  for (const [source, { after, ok }] of Object.entries(plan))
    (provider as any)[source] = { isResting: async () => false, getStream: async () => { calls.push(source); await wait(after); return ok ? stream(source) : null; } };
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
  const result = await play({ muzo: { after: 800, ok: true }, kuwo: { after: 1000, ok: true } });
  assert.deepEqual([result.source, result.calls], ["muzo", ["muzo", "kuwo"]]);
});

test("Muzo plays whenever it has the recording, even if Echo chose another copy", async () => {
  const result = await play({ kuwo: { after: 0, ok: true }, muzo: { after: 20, ok: true } });
  assert.deepEqual([result.source, result.calls], ["muzo", ["muzo"]]);
});

test("the first verified copy plays, without waiting for a slower Muzo", async () => {
  const faster = await play({ muzo: { after: 1500, ok: true }, kuwo: { after: 0, ok: true } });
  assert.deepEqual([faster.source, faster.calls], ["kuwo", ["muzo", "kuwo"]]);
  assert.ok(faster.ms < 700, String(faster.ms));
});

test("one hanging source does not keep the others waiting", async () => {
  const result = await play({ kuwo: { after: 5000, ok: false }, kugou: { after: 5000, ok: false }, joox: { after: 50, ok: true } });
  assert.equal(result.source, "joox");
  assert.ok(result.ms < 1700, String(result.ms));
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

const flacHeader = (() => {
  const bytes = new Uint8Array(42);
  bytes.set([0x66, 0x4c, 0x61, 0x43]);
  const info = (44100n << 44n) | (1n << 41n) | (15n << 36n) | (44100n * 200n);
  for (let i = 0; i < 8; i++) bytes[18 + i] = Number((info >> BigInt(56 - i * 8)) & 255n);
  return bytes;
})();
/** Muzo, Kuwo and Kugou all have the song; `counts` records the calls that matter. */
function songEverywhere(title: string, artist: string, muzoSearchMs = 0) {
  const counts = { muzoSearch: 0, muzoLookup: 0, kuwoResolve: 0 };
  let kuwoDead = "";
  const handler: Handler = async url => {
    if (url.pathname.endsWith("/ytm/search")) {
      counts.muzoSearch++;
      await wait(muzoSearchMs);
      return Response.json({ sections: [{ items: [{ type: "song", videoId: "abcdefghijk", title, artists: [{ name: artist }], durationSeconds: 200 }] }] });
    }
    if (url.pathname.endsWith("/stream/lossless")) { counts.muzoLookup++; return new Response("", { status: 404 }); }
    if (url.hostname === "search.kuwo.cn")
      return Response.json({ abslist: [{ MUSICRID: "MUSIC_1", SONGNAME: title, ARTIST: artist, DURATION: "200", FORMATS: "FLAC" }] });
    if (url.hostname === "mobiles.kugou.com") return Response.json({ status: 1, data: { info: [
      { hash: "a".repeat(32), sqhash: "b".repeat(32), songname: title, singername: artist, duration: 200, sqfilesize: 1 }] } });
    if (url.hostname === "yy.kxwa.top" && url.searchParams.get("source") === "kw")
      return Response.json({ url: `https://a.kuwo.cn/${++counts.kuwoResolve}.flac` });
    if (url.hostname === "a.kuwo.cn") return url.pathname === kuwoDead ? new Response("gone", { status: 403 })
      : new Response(flacHeader, { status: 206, headers: { "Content-Range": "bytes 0-41/30000000" } });
    try { return emptyCatalogs(url); } catch { return new Response("", { status: 404 }); }
  };
  return { counts, handler, killKuwo: (path: string) => { kuwoDead = path; } };
}
const request = (path: string, agent = "okhttp/5.5.1") => new Request(new URL(path, "https://x.example"), { headers: { "User-Agent": agent } });

test("Echo's search prepares a copy that plays without any Muzo lookup", async () => {
  const song = songEverywhere("Halo", "Beyoncé");
  const env = { MUZO_API_KEY: "prepared" };
  await withFetch(song.handler, async () => {
    const { tracks } = await (await worker.fetch(request("/search?q=Halo%20Beyonce"), env)).json() as { tracks: any[] };
    await wait(50);
    assert.deepEqual(song.counts, { muzoSearch: 1, muzoLookup: 0, kuwoResolve: 1 });
    const played = await (await worker.fetch(request("/stream/" + tracks[0].id), env)).json() as any;
    assert.equal(played.format, "flac");
    assert.deepEqual(song.counts, { muzoSearch: 1, muzoLookup: 0, kuwoResolve: 1 });
    song.killKuwo("/1.flac");
    const audio = await worker.fetch(request(played.url), env);
    assert.equal(audio.status, 206);
    assert.equal(song.counts.kuwoResolve, 2, "the dead link must not be served from memory again");
  });
});

test("a browser search prepares nothing", async () => {
  const song = songEverywhere("Halo", "Beyoncé");
  await withFetch(song.handler, async () => {
    await worker.fetch(request("/search?q=Halo%20Beyonce", "Mozilla/5.0"), { MUZO_API_KEY: "browser" });
    await wait(50);
    assert.equal(song.counts.kuwoResolve, 0);
  });
});

test("a browser search waits a while for Muzo, but Echo gets a confirmed song at once", async () => {
  const quick = songEverywhere("Halo", "Beyoncé", 1800);
  await withFetch(quick.handler, async () => {
    const { tracks } = await (await worker.fetch(request("/search?q=Halo%20Beyonce", "Mozilla/5.0"), { MUZO_API_KEY: "patience-1" })).json() as { tracks: any[] };
    assert.equal(tracks[0].provider, "Muzo");
  });
  const song = songEverywhere("Halo", "Beyoncé", 3800);
  const env = { MUZO_API_KEY: "patience-2" };
  await withFetch(song.handler, async () => {
    const search = async () => ((await (await worker.fetch(request("/search?q=Halo%20Beyonce"), env)).json()) as any).tracks.map((track: any) => track.provider);
    const started = Date.now();
    assert.deepEqual(await search(), ["Kuwo", "Kugou"]);
    assert.ok(Date.now() - started < 600);
    await wait(4000 - (Date.now() - started));
    assert.deepEqual(await search(), ["Muzo", "Kuwo", "Kugou"]);
    assert.equal(song.counts.muzoSearch, 1);
  });
});

test("queries that nothing confirms still wait for every catalog", async () => {
  for (const [query, title, artist] of [["寂句 Someone", "寂句", "読谷あかね"], ["Halo Someone", "Halo", "Beyoncé"]]) {
    const song = songEverywhere(title!, artist!, 1500);
    await withFetch(song.handler, async () => {
      const { tracks } = await (await worker.fetch(request("/search?q=" + encodeURIComponent(query!)), { MUZO_API_KEY: "wait " + query })).json() as { tracks: any[] };
      assert.equal(tracks[0].provider, "Muzo", query);
    });
  }
});

test("a range outside the file reaches Echo as 416, which it recovers from", async () => {
  const id = normalizeTrack({ upstreamId: "primary1_" + Buffer.from(JSON.stringify(item("netease", "5"))).toString("base64url"), title: "x" }).id;
  await withFetch((url, init) => {
    if (url.hostname === "api.qijieya.cn") return new Response(null, { status: 302, headers: { Location: "https://m1.music.126.net/a.flac" } });
    return new Headers(init?.headers).get("Range") === "bytes=36890305-38191556"
      ? new Response(null, { status: 416, headers: { "Content-Range": "bytes */1000" } }) : new Response(FLAC, { status: 206 });
  }, async () => {
    const { url } = await (await worker.fetch(request("/stream/" + id), {})).json() as { url: string };
    const audio = await worker.fetch(new Request(url, { headers: { Range: "bytes=36890305-38191556" } }), {});
    assert.equal(audio.status, 416);
    assert.equal(audio.headers.get("Content-Range"), "bytes */1000");
  });
});

test("a Japanese title is searched without its translation while Muzo is still busy", async () => {
  const started: Array<[string, number]> = [];
  const begin = Date.now();
  await withFetch(async url => {
    if (url.pathname.endsWith("/ytm/search")) { await wait(1200); return Response.json({ sections: [] }); }
    if (url.hostname !== "search.kuwo.cn") return emptyCatalogs(url);
    const query = url.searchParams.get("all")!;
    started.push([query, Date.now() - begin]);
    return Response.json({ abslist: query === "寂句" ? [{ MUSICRID: "MUSIC_1", SONGNAME: "寂句", ARTIST: "読谷あかね", DURATION: "200", FORMATS: "FLAC" }] : [] });
  }, async () => {
    const { tracks } = await (await worker.fetch(request("/search?q=" + encodeURIComponent("寂句 - JACK-UP Yomitan Akane"), "Mozilla/5.0"), { MUZO_API_KEY: "bare" })).json() as { tracks: any[] };
    assert.deepEqual(tracks.map(track => track.artist), ["Yomitan Akane"]);
    assert.ok(started.length === 2 && started[1]![1] < 900, JSON.stringify(started));
  });
});

test("one catalog with the right song is enough once Muzo used up its time", async () => {
  await withFetch(async url => {
    if (url.pathname.endsWith("/ytm/search")) { await wait(4500); return Response.json({ sections: [] }); }
    if (url.hostname !== "search.kuwo.cn") return emptyCatalogs(url);
    return Response.json({ abslist: [{ MUSICRID: "MUSIC_7", SONGNAME: "Late Song", ARTIST: "Late Artist", DURATION: "200", FORMATS: "FLAC" }] });
  }, async () => {
    const began = Date.now();
    const { tracks } = await (await worker.fetch(request("/search?q=Late%20Song%20Late%20Artist", "Mozilla/5.0"), { MUZO_API_KEY: "late" })).json() as { tracks: any[] };
    assert.equal(tracks[0]?.title, "Late Song");
    assert.ok(Date.now() - began < 3500, String(Date.now() - began));
  });
});

const sakura = "オーバーライド Yoshida Yasei";
/** Every catalog has the kanji-only song, and only bare titles find it on Kugou, as in the logs of 2026-12-26. */
const kanjiSong = (delays: { muzo?: number; joox?: number; netease?: number }): Handler => async url => {
  if (url.pathname.endsWith("/ytm/search")) { await wait(delays.muzo ?? 0); return Response.json({ sections: [] }); }
  if (url.hostname === "music-api.gdstudio.xyz") { await wait(delays.joox ?? 0); return new Response("", { status: 429 }); }
  if (url.hostname === "music.163.com") { await wait(delays.netease ?? 0); return Response.json({ result: { songs: [] } }); }
  if (url.hostname === "search.kuwo.cn") return Response.json({ abslist: [{ MUSICRID: "MUSIC_1", SONGNAME: "オーバーライド", ARTIST: "吉田夜世", DURATION: "138", FORMATS: "FLAC" }] });
  if (url.hostname === "mobiles.kugou.com") return Response.json({ status: 1, data: { info: url.searchParams.get("keyword") !== "オーバーライド" ? [] : [
    { hash: "a".repeat(32), sqhash: "b".repeat(32), songname: "オーバーライド", singername: "吉田夜世", duration: 138, sqfilesize: 1 }] } });
  return new Response("", { status: 404 });
};
const timedSearch = async (query: string, env: object) => {
  const began = Date.now();
  const { tracks } = await (await worker.fetch(request("/search?q=" + encodeURIComponent(query)), env as any)).json() as { tracks: any[] };
  return { ms: Date.now() - began, tracks };
};

test("a confirmed Japanese song does not wait for slow catalogs", async () => {
  await withFetch(kanjiSong({ muzo: 300, joox: 3000, netease: 3000 }), async () => {
    const { ms, tracks } = await timedSearch(sakura, { MUZO_API_KEY: "kanji-fast" });
    assert.equal(tracks[0].artist, "Yoshida Yasei");
    assert.ok(ms < 1000, String(ms));
  });
  await withFetch(kanjiSong({ muzo: 5000 }), async () => {
    const { ms, tracks } = await timedSearch(sakura, { MUZO_API_KEY: "kanji-late-muzo" });
    assert.equal(tracks[0].artist, "Yoshida Yasei");
    assert.ok(ms < 3000, String(ms));
  });
});

test("JOOX never holds back other results and rests after an error", async () => {
  let asked = 0;
  await withFetch(async (url, init) => {
    if (url.hostname === "music-api.gdstudio.xyz") { asked++; await wait(1500); return new Response("", { status: 429 }); }
    if (url.hostname === "search.kuwo.cn") return Response.json({ abslist: [{ MUSICRID: "MUSIC_1", SONGNAME: "Halo", ARTIST: "Other", DURATION: "200", FORMATS: "FLAC" }] });
    return kanjiSong({})(url, init);
  }, async () => {
    const env = { MUZO_API_KEY: "joox-rest" };
    assert.ok((await timedSearch("Halo", env)).ms < 1000);
    await wait(1600);
    await timedSearch("Halo Two", env);
    assert.equal(asked, 1);
  });
});

test("spare resolvers stay idle while the first ones work, and are cancelled after a win", async () => {
  const { raceInStages } = await import("../src/providers/resolver-race.js");
  const calls: string[] = [];
  let cancelled = 0;
  const attempt = (name: string, ms: number, ok = true) => async (signal: AbortSignal) => {
    calls.push(name);
    signal.addEventListener("abort", () => { cancelled++; });
    await wait(ms);
    if (!ok) throw new Error(name);
    return name;
  };
  assert.equal(await raceInStages([[attempt("a", 10), attempt("b", 200)], [attempt("c", 0)]], 100, 1000), "a");
  assert.deepEqual([calls.splice(0), cancelled], [["a", "b"], 2]);
  assert.equal(await raceInStages([[attempt("a", 0, false)], [attempt("c", 0)]], 5000, 9000), "c", "a failure does not wait");
  assert.equal(await raceInStages([[attempt("a", 300)], [attempt("c", 0)]], 50, 1000), "c", "silence is not waited out");
  await assert.rejects(raceInStages([[attempt("a", 500)]], 50, 100));
});
