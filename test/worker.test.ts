import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { normalizeTrack } from "../src/normalize.js";

test("Monochrome stream returns its CDN URL directly without a Worker audio proxy", async () => {
  const id = normalizeTrack({ upstreamId: "123456789", title: "Test track" }).id;
  const response = await worker.fetch(
    new Request(`https://addon.example/c/stream/${encodeURIComponent(id)}?quality=lossless`),
    {},
  );

  assert.equal(response.status, 200);
  const stream = await response.json() as { url: string; format: string };
  assert.equal(stream.format, "flac");
  assert.equal(stream.url, "https://tracks.monochrome.st/track/123456789");
  assert.notEqual(new URL(stream.url).hostname, "addon.example");
  assert.doesNotMatch(stream.url, /\/audio\//);
});

test("unprefixed addon aggregates catalog results and streams the selected provider", async () => {
  const originalFetch = globalThis.fetch;
  const requestedHosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requestedHosts.push(url.hostname);
    if (url.hostname === "arcod.xyz") {
      assert.equal(url.pathname, "/api/search");
      return Response.json({ data: { tracks: { items: [] } } });
    }
    if (url.hostname === "api.qijieya.cn") return Response.json([]);
    if (url.hostname === "music-api.gdstudio.xyz") return Response.json([]);
    assert.equal(url.hostname, "tracks.monochrome.st");
    assert.equal(url.pathname, "/search/tracks");
    return Response.json({ tracks: [{
      id: 987654321,
      title: "Fallback track",
      artistNames: ["Test Artist"],
    }] });
  }) as typeof fetch;

  try {
    const search = await worker.fetch(
      new Request("https://addon.example/search?q=Fallback%20track&quality=lossless"),
      {},
    );
    assert.equal(search.status, 200);
    const body = await search.json() as { tracks: Array<{ id: string }> };
    assert.equal(body.tracks.length, 1);

    const streamResponse = await worker.fetch(
      new Request(`https://addon.example/stream/${encodeURIComponent(body.tracks[0]!.id)}?quality=lossless`),
      {},
    );
    assert.equal(streamResponse.status, 200);
    const stream = await streamResponse.json() as { url: string; format: string };
    assert.equal(stream.format, "flac");
    assert.equal(stream.url, "https://tracks.monochrome.st/track/987654321");
    assert.ok(requestedHosts.includes("arcod.xyz"));
    assert.ok(requestedHosts.includes("api.qijieya.cn"));
    assert.ok(requestedHosts.includes("music-api.gdstudio.xyz"));
    assert.ok(requestedHosts.includes("tracks.monochrome.st"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});



test("unprefixed addon includes JOOX results in the aggregated catalog", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requested.push(url.hostname + url.searchParams.get("types")?.toString());
    if (url.hostname === "arcod.xyz") return Response.json({ data: { tracks: { items: [] } } });
    if (url.hostname === "api.qijieya.cn") return Response.json([]);
    if (url.hostname === "music-api.gdstudio.xyz") {
      const type = url.searchParams.get("types");
      if (type === "search") return Response.json([{
        id: "joox-track-123",
        name: "Test Track",
        artist: ["Test Artist"],
        pic_id: "cover-123",
        play_duration: 180,
      }]);
      if (type === "pic") return Response.json({ url: "https://img.joox.com/test-cover.jpg" });
      if (type === "url") return Response.json({ url: "https://hk.stream.music.joox.com/test.flac?vkey=test", br: 999 });
    }
    assert.equal(url.hostname, "hk.stream.music.joox.com");
    assert.equal(new Headers(init?.headers).get("Range"), "bytes=0-3");
    return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
      status: 206,
      headers: { "Content-Type": "audio/x-flac", "Content-Range": "bytes 0-3/1000" },
    });
  }) as typeof fetch;

  try {
    const search = await worker.fetch(
      new Request("https://addon.example/search?q=Test%20Track%20Test%20Artist&quality=lossless"),
      {},
    );
    assert.equal(search.status, 200);
    const body = await search.json() as { tracks: Array<{ id: string; title: string; artist: string; artworkURL?: string }> };
    assert.equal(body.tracks.length, 1);
    assert.equal(body.tracks[0]?.title, "Test Track");
    assert.equal(body.tracks[0]?.artist, "Test Artist");
    assert.equal(body.tracks[0]?.artworkURL, "https://img.joox.com/test-cover.jpg");
    assert.ok(requested.includes("arcod.xyzundefined"));
    assert.ok(requested.includes("api.qijieya.cnundefined"));
    assert.ok(requested.includes("music-api.gdstudio.xyzsearch"));
    assert.ok(requested.includes("music-api.gdstudio.xyzpic"));

    const streamResponse = await worker.fetch(
      new Request(`https://addon.example/stream/${encodeURIComponent(body.tracks[0]!.id)}?quality=lossless`),
      {},
    );
    assert.equal(streamResponse.status, 200);
    const stream = await streamResponse.json() as { url: string; format: string };
    assert.equal(stream.format, "flac");
    assert.ok(stream.url.startsWith("https://hk.stream.music.joox.com/"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("all provider letter routes expose independent addon manifests", async () => {
  const expected = [
    ["c", "com.EchoMusic.qobuz.monochrome", "Monochrome Lossless"],
    ["g", "com.EchoMusic.qobuz.netease", "NetEase"],
    ["h", "com.EchoMusic.qobuz.arcod", "ArcoD"],
    ["i", "com.EchoMusic.qobuz.soundfean", "Soundfean"],
    ["m", "com.EchoMusic.qobuz.joox", "JOOX FLAC"],
    ["n", "com.EchoMusic.qobuz.archive", "Internet Archive FLAC"],
    ["o", "com.EchoMusic.qobuz.etree", "Live Music Archive FLAC"],
  ] as const;

  for (const [letter, id, name] of expected) {
    const root = await worker.fetch(new Request(`https://addon.example/${letter}`), {});
    assert.equal(root.status, 200, `/${letter} root`);
    const manifest = await root.json() as { id: string; name: string };
    assert.equal(manifest.id, id, `/${letter} id`);
    assert.equal(manifest.name, name, `/${letter} name`);
    const file = await worker.fetch(new Request(`https://addon.example/${letter}/manifest.json`), {});
    assert.equal(file.status, 200, `/${letter}/manifest.json`);
  }
});

test("removed unavailable provider routes are no longer registered", async () => {
  for (const route of ["/a", "/a/manifest.json", "/f", "/f/manifest.json", "/j", "/j/manifest.json", "/l", "/l/manifest.json", "/b", "/b/manifest.json", "/d", "/d/manifest.json", "/e", "/e/manifest.json"]) {
    const response = await worker.fetch(new Request("https://addon.example" + route), {});
    assert.equal(response.status, 404, route);
  }
});


test("Internet Archive route returns only verified FLAC streams", async () => {
  const originalFetch = globalThis.fetch;
  const calls: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.hostname === "archive.org" && url.pathname === "/advancedsearch.php") {
      assert.match(url.searchParams.get("q") ?? "", /format:flac/);
      assert.match(url.searchParams.get("q") ?? "", /NOT collection:etree/);
      return Response.json({ response: { docs: [{
        identifier: "archive-test-item",
        title: "Test Album",
        creator: "Test Artist",
      }] } });
    }
    if (url.hostname === "archive.org" && url.pathname === "/metadata/archive-test-item") {
      return Response.json({
        metadata: { title: "Test Album", creator: "Test Artist" },
        files: [{
          name: "01 - Test Song.flac",
          format: "Flac Audio",
          size: "1000000",
          length: "180",
        }, {
          name: "02 - Fake Lossless.mp3",
          format: "Flac Audio",
          size: "500000",
          length: "120",
        }],
      });
    }
    assert.equal(url.hostname, "archive.org");
    assert.equal(url.pathname, "/download/archive-test-item/01%20-%20Test%20Song.flac");
    assert.equal(new Headers(init?.headers).get("Range"), "bytes=0-3");
    return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
      status: 206,
      headers: { "Content-Type": "audio/flac", "Content-Range": "bytes 0-3/1000000" },
    });
  }) as typeof fetch;

  try {
    const search = await worker.fetch(
      new Request("https://addon.example/n/search?q=Test%20Song%20Test%20Artist&quality=lossless"),
      {},
    );
    assert.equal(search.status, 200);
    const body = await search.json() as { tracks: Array<{ id: string; title: string; artist: string; format: string }> };
    assert.equal(body.tracks.length, 1);
    assert.equal(body.tracks[0]?.title, "Test Song");
    assert.equal(body.tracks[0]?.artist, "Test Artist");
    assert.equal(body.tracks[0]?.format, "flac");

    const streamResponse = await worker.fetch(
      new Request("https://addon.example/n/stream/" + encodeURIComponent(body.tracks[0]!.id) + "?quality=lossless"),
      {},
    );
    assert.equal(streamResponse.status, 200);
    const stream = await streamResponse.json() as { url: string; format: string; quality: string };
    assert.equal(stream.format, "flac");
    assert.equal(stream.quality, "LOSSLESS");
    assert.equal(stream.url, "https://archive.org/download/archive-test-item/01%20-%20Test%20Song.flac");
    assert.equal(calls.length, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Live Music Archive route scopes searches to the etree collection", async () => {
  const originalFetch = globalThis.fetch;
  let query = "";
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    query = url.searchParams.get("q") ?? "";
    return Response.json({ response: { docs: [] } });
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request("https://addon.example/o/search?q=Grateful%20Dead"),
      {},
    );
    assert.equal(response.status, 200);
    assert.match(query, /collection:etree/);
    const body = await response.json() as { tracks: unknown[] };
    assert.deepEqual(body.tracks, []);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Internet Archive browser pages use their own search and stream routes", async () => {
  for (const [letter, name] of [["n", "Internet Archive"], ["o", "Live Music Archive"]] as const) {
    const response = await worker.fetch(new Request("https://addon.example/" + letter + "/web"), {});
    assert.equal(response.status, 200);
    assert.match(response.headers.get("Content-Type") ?? "", /text\/html/);
    assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
    const html = await response.text();
    assert.match(html, new RegExp("Echo Music · " + name + " FLAC"));
    assert.match(html, new RegExp("Search and stream music from " + name));
    assert.ok(html.includes("xhr('/" + letter + "/search?"));
    assert.ok(html.includes("xhr('/" + letter + "/stream/"));
    assert.equal(html.includes("xhr('/search?"), false);
    assert.equal(html.includes("xhr('/stream/"), false);
  }
});

test("NetEase route root and manifest remain available", async () => {
  const root = await worker.fetch(new Request("https://addon.example/g"), {});
  assert.equal(root.status, 200);
  const manifest = await root.json() as { id: string; name: string };
  assert.equal(manifest.id, "com.EchoMusic.qobuz.netease");
  assert.equal(manifest.name, "NetEase");

  const rootSlash = await worker.fetch(new Request("https://addon.example/g/"), {});
  assert.equal(rootSlash.status, 200);

  const oldRoute = await worker.fetch(new Request("https://addon.example/z/manifest.json"), {});
  assert.equal(oldRoute.status, 404);
});


test("Monochrome diagnostic measures sequential 256 KB and 1 MB transfers", async () => {
  const originalFetch = globalThis.fetch;
  const id = normalizeTrack({ upstreamId: "987654321", title: "Diagnostic transfer test" }).id;
  const receivedRanges: string[] = [];

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    receivedRanges.push(new Headers(init?.headers).get("Range") ?? "");
    const range = receivedRanges.at(-1);
    const length = range === "bytes=0-262143" ? 256 * 1024 : 1024 * 1024;
    return new Response(new Uint8Array(length), {
      status: 206,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": String(length),
        "Content-Range": `bytes 0-${length - 1}/2000000`,
        "Accept-Ranges": "bytes",
      },
    });
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request(`https://addon.example/debug/monochrome/${encodeURIComponent(id)}`),
      {},
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { ok: boolean; probes: Array<{ status: number; targetBytes: number; bytesReceived: number }> };
    assert.equal(body.ok, true);
    assert.deepEqual(receivedRanges, ["bytes=0-262143", "bytes=0-1048575"]);
    assert.equal(body.probes[0]?.status, 206);
    assert.equal(body.probes[0]?.targetBytes, 256 * 1024);
    assert.equal(body.probes[0]?.bytesReceived, 256 * 1024);
    assert.equal(body.probes[1]?.status, 206);
    assert.equal(body.probes[1]?.targetBytes, 1024 * 1024);
    assert.equal(body.probes[1]?.bytesReceived, 1024 * 1024);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("NetEase browser page uses isolated NetEase search and stream routes", async () => {
  const response = await worker.fetch(new Request("https://addon.example/g/web"), {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") ?? "", /text\/html/);
  const html = await response.text();
  assert.match(html, /xhr\('\/g\/search\?/);
  assert.match(html, /xhr\('\/g\/stream\//);
    assert.equal(html.includes("xhr('/stream/"), false);
    assert.equal(html.includes("xhr('/stream/"), false);
});

test("ArcoD browser page uses isolated ArcoD search and stream routes", async () => {
  const response = await worker.fetch(new Request("https://addon.example/h/web"), {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") ?? "", /text\/html/);
  assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
  const html = await response.text();
  assert.match(html, /Echo Music · ArcoD FLAC/);
  assert.match(html, /Search and stream music from ArcoD/);
  assert.match(html, /xhr\('\/h\/search\?/);
  assert.match(html, /xhr\('\/h\/stream\//);
    assert.equal(html.includes("xhr('/stream/"), false);
    assert.equal(html.includes("xhr('/stream/"), false);
});


test("NetEase stream diagnostics accept raw numeric track IDs", async () => {
  const originalFetch = globalThis.fetch;
  const requestedUrls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requestedUrls.push(url.toString());
    if (url.hostname === "api.qijieya.cn") {
      assert.equal(url.searchParams.get("server"), "netease");
      assert.equal(url.searchParams.get("type"), "url");
      assert.equal(url.searchParams.get("id"), "416892104");
      assert.equal(url.searchParams.get("br"), "2000");
      assert.equal(init?.redirect, "manual");
      return new Response(null, {
        status: 302,
        headers: { Location: "https://m701.music.126.net/test-track.flac" },
      });
    }
    assert.equal(url.hostname, "m701.music.126.net");
    assert.equal(new Headers(init?.headers).get("Range"), "bytes=0-3");
    return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
      status: 206,
      headers: {
        "Content-Type": "audio/flac",
        "Content-Range": "bytes 0-3/4",
        "Content-Length": "4",
      },
    });
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request("https://addon.example/g/debug/stream/416892104?quality=LOSSLESS"),
      {},
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { stage: string; signature: string; httpStatus: number };
    assert.equal(body.stage, "audio_probe");
    assert.equal(body.signature, "flac");
    assert.equal(body.httpStatus, 206);
    assert.equal(requestedUrls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("unprefixed addon manifest remains available with the NetEase-primary provider", async () => {
  const response = await worker.fetch(new Request("https://addon.example/manifest.json"), {});
  assert.equal(response.status, 200);
  const manifest = await response.json() as { id: string; name: string };
  assert.equal(manifest.id, "com.echomusic.lossless");
  assert.equal(manifest.name, "Lossless");
});

test("JOOX route searches independently and only returns streams with a real FLAC signature", async () => {
  const originalFetch = globalThis.fetch;
  const calls: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url);
    if (url.hostname === "music-api.gdstudio.xyz") {
      assert.equal(url.pathname, "/api.php");
      assert.equal(url.searchParams.get("source"), "joox");
      assert.equal(new Headers(init?.headers).get("Referer"), "https://music.gdstudio.xyz/");
      if (url.searchParams.get("types") === "pic") {
        assert.equal(url.searchParams.get("id"), "cover-123");
        assert.equal(url.searchParams.get("size"), "500");
        return Response.json({ url: "https://img.joox.com/test-cover.jpg" });
      }
      if (url.searchParams.get("types") === "search") {
        assert.equal(url.searchParams.get("name"), "Fly Away TheFatRat");
        return Response.json([{
          id: "9gGeMsr0vIq_Hw9qUwIZeA==",
          name: "Fly Away",
          artist: ["TheFatRat", "Anjulie"],
          album: "Fly Away",
          pic_id: "cover-123",
          play_duration: 214,
        }]);
      }
      assert.equal(url.searchParams.get("types"), "url");
      assert.equal(url.searchParams.get("id"), "9gGeMsr0vIq_Hw9qUwIZeA==");
      assert.equal(url.searchParams.get("br"), "999");
      return Response.json({ url: "https://hk.stream.music.joox.com/test.flac?vkey=test", br: 999 });
    }
    assert.equal(url.hostname, "hk.stream.music.joox.com");
    assert.equal(new Headers(init?.headers).get("Range"), "bytes=0-3");
    return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
      status: 206,
      headers: { "Content-Type": "audio/x-flac", "Content-Range": "bytes 0-3/1000" },
    });
  }) as typeof fetch;

  try {
    const search = await worker.fetch(
      new Request("https://addon.example/m/search?q=Fly%20Away%20TheFatRat&quality=LOSSLESS"),
      {},
    );
    assert.equal(search.status, 200);
    const results = await search.json() as { tracks: Array<{ id: string; title: string; artist: string; duration?: number; artworkURL?: string; format?: string }> };
    assert.equal(results.tracks.length, 1);
    assert.equal(results.tracks[0]?.title, "Fly Away");
    assert.equal(results.tracks[0]?.artist, "TheFatRat, Anjulie");
    assert.equal(results.tracks[0]?.duration, 214);
    assert.equal(results.tracks[0]?.artworkURL, "https://img.joox.com/test-cover.jpg");

    const streamResponse = await worker.fetch(
      new Request(`https://addon.example/m/stream/${encodeURIComponent(results.tracks[0]!.id)}?quality=LOSSLESS`),
      {},
    );
    assert.equal(streamResponse.status, 200);
    const stream = await streamResponse.json() as { url: string; format: string; quality: string };
    assert.equal(stream.format, "flac");
    assert.equal(stream.quality, "LOSSLESS");
    assert.match(stream.url, /^https:\/\/hk\.stream\.music\.joox\.com\//);
    assert.deepEqual(calls.map(url => url.searchParams.get("types")), ["search", "pic", "url"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("JOOX ranking prioritizes artist matches over title-only matches", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname !== "music-api.gdstudio.xyz") throw new Error("Unexpected host");
    assert.equal(url.searchParams.get("types"), "search");
    return Response.json([
      { id: "wrong-1", name: "Loser", artist: ["Other Artist"] },
      { id: "wrong-2", name: "Loser (Remix)", artist: ["Various Artists"] },
      { id: "right", name: "Loser", artist: ["Tame Impala"] },
      { id: "wrong-3", name: "Loser", artist: ["The Hit Crew"] },
    ]);
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request("https://addon.example/m/search?q=Loser%20Tame%20Impala"),
      {},
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { tracks: Array<{ title: string; artist: string }> };
    assert.equal(body.tracks[0]?.title, "Loser");
    assert.equal(body.tracks[0]?.artist, "Tame Impala");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("JOOX browser page uses its isolated search and stream routes", async () => {
  const response = await worker.fetch(new Request("https://addon.example/m/web"), {});
  assert.equal(response.status, 200);
  assert.match(response.headers.get("Content-Type") ?? "", /text\/html/);
  assert.match(response.headers.get("Cache-Control") ?? "", /no-store/);
  const html = await response.text();
  assert.match(html, /Echo Music · JOOX FLAC/);
  assert.match(html, /Search and stream music from JOOX/);
  assert.match(html, /xhr\('\/m\/search\?/);
  assert.match(html, /xhr\('\/m\/stream\//);
    assert.equal(html.includes("xhr('/stream/"), false);
    assert.equal(html.includes("xhr('/stream/"), false);
});


test("JOOX rejects a lossy payload even when the stream URL ends in .flac", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === "music-api.gdstudio.xyz" && url.searchParams.get("types") === "search") {
      return Response.json([{ id: "lossy-track-id", name: "Fake FLAC", artist: ["Test Artist"] }]);
    }
    if (url.hostname === "music-api.gdstudio.xyz") {
      assert.equal(url.searchParams.get("br"), "999");
      return Response.json({ url: "https://hk.stream.music.joox.com/fake.flac?vkey=test" });
    }
    return new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), {
      status: 206,
      headers: { "Content-Type": "audio/mpeg", "Content-Range": "bytes 0-3/1000" },
    });
  }) as typeof fetch;

  try {
    const search = await worker.fetch(new Request("https://addon.example/m/search?q=Fake%20FLAC"), {});
    const results = await search.json() as { tracks: Array<{ id: string }> };
    const stream = await worker.fetch(
      new Request(`https://addon.example/m/stream/${encodeURIComponent(results.tracks[0]!.id)}?quality=LOSSLESS`),
      {},
    );
    assert.equal(stream.status, 404);
    const body = await stream.json() as { error: string };
    assert.equal(body.error, "track not available");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
