import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { NeteaseProvider } from "../src/providers/netease.js";

test("NetEase search maps Meting results to addon tracks", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    assert.equal(url.searchParams.get("server"), "netease");
    assert.equal(url.searchParams.get("type"), "search");
    assert.equal(url.searchParams.get("id"), "Daft Punk");
    return new Response(JSON.stringify([{
      name: "Get Lucky",
      artist: "Daft Punk",
      album: "Random Access Memories",
      url: "https://api.example/meting/?type=url&id=123456",
      pic: "https://img.example/cover.jpg",
      duration: 369000,
    }]), { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;

  try {
    const provider = new NeteaseProvider(loadConfig({ NETEASE_METING_BASE_URL: "https://api.example/meting/" }));
    const tracks = await provider.search("Daft Punk", "LOSSLESS", "auto");
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].upstreamId, "123456");
    assert.equal(tracks[0].title, "Get Lucky");
    assert.equal(tracks[0].artist, "Daft Punk");
    assert.equal(tracks[0].duration, 369);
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
