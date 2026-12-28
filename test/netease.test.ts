import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { NeteaseProvider } from "../src/providers/netease.js";

test("NetEase search uses the official API and maps international songs", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.href, "https://music.163.com/api/search/get");
    assert.equal(init?.method, "POST");
    const params = new URLSearchParams(String(init?.body));
    assert.equal(params.get("s"), "Daft Punk");
    assert.equal(params.get("type"), "1");
    assert.equal(params.get("limit"), "20");
    assert.equal(params.get("offset"), "0");
    assert.equal(new Headers(init?.headers).get("referer"), "https://music.163.com/");
    return new Response(JSON.stringify({ result: { songs: [{
      id: 123456,
      name: "Get Lucky",
      artists: [{ name: "Daft Punk" }, { name: "Pharrell Williams" }],
      album: { name: "Random Access Memories", picUrl: "https://img.example/cover.jpg" },
      dt: 369000,
    }] } }), { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  try {
    const provider = new NeteaseProvider(loadConfig({ NETEASE_METING_BASE_URL: "https://api.example/meting/" }));
    const tracks = await provider.search("Daft Punk", "LOSSLESS", "auto");
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].upstreamId, "123456");
    assert.equal(tracks[0].title, "Get Lucky");
    assert.equal(tracks[0].artist, "Daft Punk, Pharrell Williams");
    assert.equal(tracks[0].album, "Random Access Memories");
    assert.equal(tracks[0].duration, 369);
    assert.equal(tracks[0].artworkURL, "https://img.example/cover.jpg");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("NetEase stream follows the Meting redirect and verifies FLAC bytes", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; range: string | null }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url: url.toString(), range: new Headers(init?.headers).get("Range") });
    if (url.hostname === "api.example") {
      assert.equal(url.searchParams.get("type"), "url");
      assert.equal(url.searchParams.get("id"), "123456");
      assert.equal(url.searchParams.get("br"), "2000");
      return new Response(null, { status: 302, headers: { Location: "https://cdn.example/track.flac" } });
    }
    assert.equal(url.href, "https://cdn.example/track.flac");
    assert.equal(new Headers(init?.headers).get("Range"), "bytes=0-15");
    return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00]), {
      status: 206,
      headers: { "Content-Type": "application/octet-stream", "Content-Range": "bytes 0-5/6" },
    });
  }) as typeof fetch;

  try {
    const provider = new NeteaseProvider(loadConfig({ NETEASE_METING_BASE_URL: "https://api.example/meting/" }));
    const stream = await provider.getStream("123456", "LOSSLESS", "auto");
    assert.equal(stream?.url, "https://cdn.example/track.flac");
    assert.equal(stream?.format, "flac");
    assert.equal(stream?.codec, "flac");
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("NetEase does not advertise an MP3 response as lossless", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "api.example")
      return new Response(null, { status: 302, headers: { Location: "https://cdn.example/track.mp3" } });
    return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04, 0x00]), { status: 206 });
  }) as typeof fetch;

  try {
    const provider = new NeteaseProvider(loadConfig({ NETEASE_METING_BASE_URL: "https://api.example/meting/" }));
    const stream = await provider.getStream("123456", "LOSSLESS", "auto");
    assert.equal(stream, null);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("NetEase search falls back to the Meting cover endpoint when artwork is missing", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ result: { songs: [{
    id: 987654,
    name: "Coverless Track",
    artists: [{ name: "Test Artist" }],
    duration: 180000,
  }] } }), { headers: { "Content-Type": "application/json" } })) as typeof fetch;

  try {
    const provider = new NeteaseProvider(loadConfig({ NETEASE_METING_BASE_URL: "https://api.example/meting/" }));
    const tracks = await provider.search("Coverless Track", "LOSSLESS", "auto");
    assert.equal(tracks[0]?.duration, 180);
    assert.equal(
      tracks[0]?.artworkURL,
      "https://api.example/meting/?server=netease&type=pic&id=987654&cover=500",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("NetEase defaults to the same Meting API used for the verified FLAC test", () => {
  const config = loadConfig({});
  assert.equal(config.neteaseBaseUrl, "https://api.qijieya.cn/meting/");
});

test("root provider falls through to official NetEase search and wraps its track IDs", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname !== "music.163.com") throw new Error("Force earlier root providers to fall through");
    assert.equal(url.pathname, "/api/search/get");
    assert.equal(init?.method, "POST");
    const params = new URLSearchParams(String(init?.body));
    assert.equal(params.get("s"), "Primary Test Song");
    return new Response(JSON.stringify({ result: { songs: [{
      id: 1820944399,
      name: "Primary Test Song",
      artists: [{ name: "Test Artist" }],
      album: { name: "Test Album", picUrl: "https://img.example/primary.jpg" },
      dt: 180000,
    }] } }), { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  try {
    const { PrimaryFallbackProvider } = await import("../src/providers/primary-fallback.js");
    const provider = new PrimaryFallbackProvider(loadConfig({}));
    const tracks = await provider.search("Primary Test Song", "LOSSLESS", "auto");
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, "Primary Test Song");
    assert.equal(tracks[0]?.artist, "Test Artist");
    assert.match(tracks[0]?.upstreamId ?? "", /^primary1_/);
    const payload = JSON.parse(Buffer.from((tracks[0]?.upstreamId ?? "").slice(9), "base64url").toString("utf8"));
    assert.equal(payload.source, "netease");
    assert.equal(payload.id, "1820944399");
  } finally { globalThis.fetch = originalFetch; }
});

test("root never falls back to the removed Monochrome provider or to an MP3", async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.toString());
    if (url.hostname === "api.qijieya.cn" && url.searchParams.get("type") === "url")
      return new Response(null, { status: 302, headers: { Location: "https://m8.music.126.net/test.mp3" } });
    if (url.hostname === "m8.music.126.net") return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 206 });
    if (url.hostname === "tracks.monochrome.st" && url.pathname === "/search/tracks")
      return new Response(JSON.stringify({ tracks: [{ id: "mono-track-1", title: "Primary Test Song", artistNames: ["Test Artist"] }] }),
        { headers: { "Content-Type": "application/json" } });
    throw new Error("Unexpected URL " + url);
  }) as typeof fetch;
  try {
    const { PrimaryFallbackProvider } = await import("../src/providers/primary-fallback.js");
    const provider = new PrimaryFallbackProvider(loadConfig({}));
    const wrappedId = "primary1_" + Buffer.from(JSON.stringify({ source: "netease", id: "1820944399", title: "Primary Test Song", artist: "Test Artist" })).toString("base64url");
    const stream = await provider.getStream(wrappedId, "LOSSLESS", "auto");
    assert.equal(stream, null);
    assert.ok(calls.some(url => url.includes("type=url&id=1820944399")));
    assert.ok(!calls.some(url => /monochrome|arcod/i.test(url)));
  } finally { globalThis.fetch = originalFetch; }
});

test("NetEase search asks again after a refusal, but not when nothing matches", async () => {
  const original = globalThis.fetch;
  const answers: unknown[] = [{ code: 405 }, { code: 200, result: { songs: [{ id: 5, name: "Halo" }] } }, { code: 200, result: { songCount: 0 } }];
  let asked = 0;
  globalThis.fetch = (async () => Response.json(answers[asked++])) as typeof fetch;
  try {
    const provider = new NeteaseProvider(loadConfig({}));
    assert.equal((await provider.search("Halo", "LOSSLESS", "auto")).length, 1);
    assert.deepEqual(await provider.search("Nothing", "LOSSLESS", "auto"), []);
    assert.equal(asked, 3);
  } finally { globalThis.fetch = original; }
});
