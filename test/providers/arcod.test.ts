import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../../src/config.js";
import { PublicFallbackProvider } from "../../src/providers/public-fallback.js";

function responseWithUrl(bytes: number[], url: string): Response {
  const response = new Response(new Uint8Array(bytes), {
    status: 206,
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Range": `bytes 0-${bytes.length - 1}/5000000`,
      "Content-Length": String(bytes.length),
    },
  });
  Object.defineProperty(response, "url", { value: url });
  return response;
}

function arcodSearchPayload() {
  return {
    data: {
      tracks: {
        items: [
          {
            id: 1068442,
            title: "One More Time",
            performer: { name: "Daft Punk" },
            album: { title: "Discovery", image: { large: "https://img.example/discovery.jpg" } },
            duration: 320,
            maximum_bit_depth: 24,
          },
          {
            id: 1068443,
            title: "Unverified format",
            performer: { name: "Daft Punk" },
            album: { title: "Discovery" },
            duration: 200,
            maximum_bit_depth: 0,
          },
        ],
      },
    },
  };
}

test("ArcoD search returns only tracks marked as lossless FLAC", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "arcod.xyz");
    assert.equal(url.pathname, "/api/search");
    assert.equal(url.searchParams.get("q"), "Daft Punk");
    return Response.json(arcodSearchPayload());
  }) as typeof fetch;

  try {
    const provider = new PublicFallbackProvider(loadConfig({}), "arcod");
    const tracks = await provider.search("Daft Punk", "LOSSLESS", "auto");
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, "One More Time");
    assert.equal(tracks[0]?.artist, "Daft Punk");
    assert.equal(tracks[0]?.format, "flac");
    assert.equal(tracks[0]?.audioQuality, "LOSSLESS");
    assert.match(tracks[0]?.upstreamId ?? "", /"sourceId":"arcod:1068442"/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ArcoD stream verifies the FLAC signature before returning a playable URL", async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ host: string; path: string; quality: string | null; range: string | null }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({
      host: url.hostname,
      path: url.pathname,
      quality: url.searchParams.get("quality"),
      range: new Headers(init?.headers).get("Range"),
    });
    if (url.hostname === "arcod.xyz" && url.pathname === "/api/search")
      return Response.json(arcodSearchPayload());
    if (url.hostname === "arcod.xyz" && url.pathname === "/api/player/stream/1068442") {
      assert.equal(url.searchParams.get("quality"), "27");
      return Response.json({
        url: "https://cdn.arcod.example/one-more-time.flac",
        format: "flac",
        encrypted: false,
      });
    }
    assert.equal(url.href, "https://cdn.arcod.example/one-more-time.flac");
    assert.equal(new Headers(init?.headers).get("Range"), "bytes=0-3");
    return responseWithUrl([0x66, 0x4c, 0x61, 0x43], url.toString());
  }) as typeof fetch;

  try {
    const provider = new PublicFallbackProvider(loadConfig({}), "arcod");
    const [track] = await provider.search("Daft Punk", "LOSSLESS", "auto");
    assert.ok(track);
    const stream = await provider.getStream(track.upstreamId, "LOSSLESS", "auto");
    assert.equal(stream?.url, "https://cdn.arcod.example/one-more-time.flac");
    assert.equal(stream?.format, "flac");
    assert.equal(stream?.quality, "LOSSLESS");
    assert.equal(calls.filter(call => call.range === "bytes=0-3").length, 1);
    assert.equal(calls.find(call => call.path === "/api/player/stream/1068442")?.quality, "27");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("ArcoD rejects a stream whose bytes are not FLAC, even when metadata says FLAC", async () => {
  const originalFetch = globalThis.fetch;
  let probeCount = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "arcod.xyz" && url.pathname === "/api/search")
      return Response.json(arcodSearchPayload());
    if (url.hostname === "arcod.xyz" && url.pathname === "/api/player/stream/1068442") {
      return Response.json({
        url: "https://cdn.arcod.example/not-flac",
        format: "flac",
        encrypted: false,
      });
    }
    probeCount++;
    assert.equal(new Headers(init?.headers).get("Range"), "bytes=0-3");
    return responseWithUrl([0x49, 0x44, 0x33, 0x03], url.toString());
  }) as typeof fetch;

  try {
    const provider = new PublicFallbackProvider(loadConfig({}), "arcod");
    const [track] = await provider.search("Daft Punk", "LOSSLESS", "auto");
    assert.ok(track);
    const stream = await provider.getStream(track.upstreamId, "LOSSLESS", "auto");
    assert.equal(stream, null);
    assert.equal(probeCount, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
