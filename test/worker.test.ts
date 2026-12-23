import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { normalizeTrack } from "../src/normalize.js";

test("root audio proxy does not misroute NetEase tracks through the Muzo-only handler", async () => {
  const originalFetch = globalThis.fetch;
  const upstreamId = "primary1_" + Buffer.from(JSON.stringify({
    source: "netease", id: "416892104", title: "Test NetEase track", artist: "Test Artist",
  })).toString("base64url");
  const id = normalizeTrack({ upstreamId, title: "Test NetEase track" }).id;
  const ranges: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === "api.qijieya.cn") {
      assert.equal(url.searchParams.get("server"), "netease");
      assert.equal(url.searchParams.get("type"), "url");
      assert.equal(url.searchParams.get("id"), "416892104");
      return new Response(null, {
        status: 302,
        headers: { Location: "https://m701.music.126.net/test-track.flac" },
      });
    }
    assert.equal(url.hostname, "m701.music.126.net");
    ranges.push(headers.get("Range") ?? "");
    const range = headers.get("Range");
    const bytes = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00]);
    return new Response(bytes, {
      status: 206,
      headers: {
        "Content-Type": "audio/flac",
        "Content-Range": range === "bytes=0-15" ? "bytes 0-5/1000" : "bytes 0-5/1000",
        "Accept-Ranges": "bytes",
      },
    });
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request(`https://addon.example/audio/${encodeURIComponent(id)}`, {
        headers: { Range: "bytes=0-5" },
      }),
      {},
    );
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("Content-Type"), "audio/flac");
    assert.ok(ranges.includes("bytes=0-15"), "NetEase stream probe should run");
    assert.ok(ranges.includes("bytes=0-5"), "client Range should reach the CDN");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Monochrome stream returns its CDN URL directly without a Worker audio proxy", async () => {
  const id = normalizeTrack({ upstreamId: "123456789", title: "Test track" }).id;
  const response = await worker.fetch(
    new Request(`https://addon.example/c/stream/${encodeURIComponent(id)}?quality=lossless`),
    { MUZO_API_KEY: "test-muzo-key" },
  );

  assert.equal(response.status, 200);
  const stream = await response.json() as { url: string; format: string };
  assert.equal(stream.format, "flac");
  assert.equal(stream.url, "https://tracks.monochrome.st/track/123456789");
  assert.notEqual(new URL(stream.url).hostname, "addon.example");
  assert.doesNotMatch(stream.url, /\/audio\//);
});

test("root searches enabled providers without querying disabled ArcoD or Monochrome", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requested.push(url.hostname + url.pathname);
    if (url.hostname === "data.kouzu.in") {
      assert.equal(url.pathname, "/api/v1/ytm/search");
      assert.equal(new Headers(init?.headers).get("X-API-Key"), "test-muzo-key");
      return Response.json({ sections: [] });
    }
    if (url.hostname === "music.163.com") return Response.json({ result: { songs: [] } });
    if (url.hostname === "music-api.gdstudio.xyz") return Response.json([]);
    throw new Error("Unexpected request from disabled or unknown provider: " + url);
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request("https://addon.example/search?q=No%20matching%20track"),
      { MUZO_API_KEY: "test-muzo-key" },
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { tracks: unknown[] };
    assert.deepEqual(body.tracks, []);
    // Three progressively narrower query variants are tried serially when
    // the providers return no relevant result. Each round queries the enabled sources, but Muzo only in the first.
    assert.equal(requested.length, 13);
    assert.equal(requested.filter(value => value === "data.kouzu.in/api/v1/ytm/search").length, 1);
    assert.equal(requested.filter(value => value === "music.163.com/api/search/get").length, 3);
    assert.equal(requested.filter(value => value === "music-api.gdstudio.xyz/api.php").length, 3);
    assert.ok(!requested.some(value => /arcod|monochrome/i.test(value)));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("root uses JOOX after Muzo and NetEase return no results", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requested.push(url.hostname + url.searchParams.get("types")?.toString());
    if (url.hostname === "data.kouzu.in") {
      assert.equal(url.pathname, "/api/v1/ytm/search");
      assert.equal(new Headers(init?.headers).get("X-API-Key"), "test-muzo-key");
      return Response.json({ sections: [] });
    }
    if (url.hostname === "music.163.com") return Response.json({ result: { songs: [] } });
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
      { MUZO_API_KEY: "test-muzo-key" },
    );
    assert.equal(search.status, 200);
    const body = await search.json() as { tracks: Array<{ id: string; title: string; artist: string; artworkURL?: string }> };
    assert.equal(body.tracks.length, 1);
    assert.equal(body.tracks[0]?.title, "Test Track");
    assert.equal(body.tracks[0]?.artist, "Test Artist");
    assert.equal(body.tracks[0]?.artworkURL, "https://img.joox.com/test-cover.jpg");
    assert.ok(requested.includes("data.kouzu.inundefined"));
    assert.ok(requested.includes("music.163.comundefined"));
    assert.ok(requested.includes("music-api.gdstudio.xyzsearch"));
    assert.ok(requested.includes("music-api.gdstudio.xyzpic"));
    assert.equal(requested.length, 6, "a successful first-round search should not launch narrower retry rounds");

    const streamResponse = await worker.fetch(
      new Request(`https://addon.example/stream/${encodeURIComponent(body.tracks[0]!.id)}?quality=lossless`),
      { MUZO_API_KEY: "test-muzo-key" },
    );
    assert.equal(streamResponse.status, 200);
    const stream = await streamResponse.json() as { url: string; format: string };
    assert.equal(stream.format, "flac");
    assert.ok(stream.url.startsWith("https://addon.example/audio/"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("all provider letter routes expose independent addon manifests", async () => {
  const expected = [
    ["a", "com.EchoMusic.qobuz.qobuzdl", "Qobuz-DL"],
    ["b", "com.EchoMusic.qobuz.lastbabe", "LastBabe"],
    ["c", "com.EchoMusic.qobuz.monochrome", "Monochrome Lossless"],
    ["d", "com.EchoMusic.qobuz.deezer", "Deezer"],
    ["e", "com.EchoMusic.qobuz.eljohnzc", "Eljohnzc"],
    ["f", "com.EchoMusic.qobuz.instable", "Instable"],
    ["g", "com.EchoMusic.qobuz.netease", "NetEase"],
    ["h", "com.EchoMusic.qobuz.arcod", "ArcoD"],
    ["i", "com.EchoMusic.qobuz.soundfean", "Soundfean"],
    ["j", "com.EchoMusic.qobuz.audius", "Audius Original FLAC"],
    ["k", "com.EchoMusic.qobuz.archive", "Internet Archive FLAC"],
    ["l", "com.EchoMusic.qobuz.jamendo", "Jamendo FLAC"],
    ["m", "com.EchoMusic.qobuz.joox", "JOOX FLAC"],
    ["n", "com.EchoMusic.qobuz.muzo", "Muzo Data FLAC"],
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
      new Request(`https://addon.example/c/debug/monochrome/${encodeURIComponent(id)}`),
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
  assert.doesNotMatch(html, /xhr\('\/search\?/);
  assert.doesNotMatch(html, /xhr\('\/stream\//);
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
  assert.doesNotMatch(html, /xhr\('\/search\?/);
  assert.doesNotMatch(html, /xhr\('\/stream\//);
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
    assert.deepEqual(calls.map(url => url.searchParams.get("types") ?? "probe"), ["search", "pic", "url", "probe"]);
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
  assert.doesNotMatch(html, /xhr\('\/search\?/);
  assert.doesNotMatch(html, /xhr\('\/stream\//);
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


test("Muzo searches YouTube Music and only streams verified FLAC through an authenticated Range proxy", async () => {
  const originalFetch = globalThis.fetch;
  const seen: Array<{ url: URL; headers: Headers }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    seen.push({ url, headers });
    if (url.hostname === "data.kouzu.in" && url.pathname === "/api/v1/ytm/search") {
      assert.equal(url.searchParams.get("q"), "Hatsune Miku");
      return Response.json({
        query: "Hatsune Miku",
        filter: "all",
        topResult: { type: "artist", id: "artist-id", title: "Hatsune Miku" },
        sections: [{ title: "Top result related", items: [{
          type: "song", id: "OjoLYGcbJcI", videoId: "OjoLYGcbJcI",
          title: "Monitoring (feat. Hatsune Miku)", duration: "2:57", durationSeconds: 177,
          artists: [{ name: "DECO*27" }],
          thumbnails: [{ url: "https://yt3.googleusercontent.com/cover", width: 120, height: 120 }],
        }] }],
      });
    }
    if (url.hostname === "data.kouzu.in" && url.pathname === "/api/v1/stream/lossless") {
      assert.equal(url.searchParams.get("id"), "OjoLYGcbJcI");
      assert.equal(headers.get("X-API-Key"), "test-muzo-key");
      return Response.json({ id: "OjoLYGcbJcI", format: "flac", url: "https://cdn.muzo.example/monitoring.flac" });
    }
    if (url.hostname === "cdn.muzo.example") {
      assert.equal(headers.get("Authorization"), "Bearer test-muzo-key");
      const range = headers.get("Range");
      if (range === "bytes=0-3") return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
        status: 206, headers: { "Content-Type": "audio/flac", "Content-Range": "bytes 0-3/1000" },
      });
      return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00]), {
        status: 206, headers: { "Content-Type": "audio/flac", "Content-Length": "5", "Content-Range": "bytes 0-4/1000" },
      });
    }
    throw new Error("Unexpected Muzo request: " + url);
  }) as typeof fetch;

  try {
    const env = { MUZO_API_KEY: "test-muzo-key" };
    const search = await worker.fetch(new Request("https://addon.example/n/search?q=Hatsune%20Miku"), env);
    assert.equal(search.status, 200);
    const results = await search.json() as { tracks: Array<{ id: string; title: string; artist: string; duration: number; format: string }> };
    assert.equal(results.tracks.length, 1);
    assert.equal(results.tracks[0]?.title, "Monitoring (feat. Hatsune Miku)");
    assert.equal(results.tracks[0]?.artist, "DECO*27");
    assert.equal(results.tracks[0]?.duration, 177);
    assert.equal(results.tracks[0]?.format, "flac");

    const stream = await worker.fetch(new Request(
      "https://addon.example/n/stream/" + encodeURIComponent(results.tracks[0]!.id) + "?quality=LOSSLESS"
    ), env);
    assert.equal(stream.status, 200);
    const rendition = await stream.json() as { url: string; format: string };
    assert.equal(rendition.format, "flac");
    assert.match(rendition.url, /^https:\/\/addon\.example\/n\/audio\//);

    const audio = await worker.fetch(new Request(rendition.url, { headers: { Range: "bytes=0-4" } }), env);
    assert.equal(audio.status, 206);
    assert.equal(audio.headers.get("Content-Type"), "audio/flac");
    assert.equal(audio.headers.get("Content-Range"), "bytes 0-4/1000");
    assert.equal(seen.at(-1)?.headers.get("Range"), "bytes=0-4");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("Muzo excludes video-only search results and keeps actual song results", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "data.kouzu.in");
    assert.equal(url.pathname, "/api/v1/ytm/search");
    return Response.json({
      query: "オーバーライド",
      topResult: {
        type: "video",
        id: "video-result",
        videoId: "abcdefghijk",
        title: "オーバーライド - Override",
        subtitle: "Video",
      },
      sections: [{
        title: "Songs",
        items: [
          {
            type: "song",
            id: "abcdefghijk",
            videoId: "abcdefghijk",
            title: "オーバーライド - Override",
            subtitle: "Video",
          },
          {
            type: "song",
            id: "lmnopqrstuv",
            videoId: "lmnopqrstuv",
            title: "オーバーライド - Override",
            subtitle: "Yoshida Yasei",
            durationSeconds: 138,
            artists: [{ name: "Yoshida Yasei" }],
          },
        ],
      }],
    });
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request("https://addon.example/n/search?q=%E3%82%AA%E3%83%BC%E3%83%90%E3%83%BC%E3%83%A9%E3%82%A4%E3%83%89"),
      { MUZO_API_KEY: "test-muzo-key" },
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { tracks: Array<{ title: string; artist: string }> };
    assert.equal(body.tracks.length, 1);
    assert.equal(body.tracks[0]?.title, "オーバーライド - Override");
    assert.equal(body.tracks[0]?.artist, "Yoshida Yasei");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("root starts with Muzo and returns its YouTube Music song results", async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requested.push(url.hostname + url.pathname);
    assert.equal(url.hostname, "data.kouzu.in");
    assert.equal(url.pathname, "/api/v1/ytm/search");
    assert.equal(new Headers(init?.headers).get("X-API-Key"), "test-muzo-key");
    return Response.json({
      sections: [{ title: "Songs", items: [{
        type: "song", id: "OjoLYGcbJcI", videoId: "OjoLYGcbJcI",
        title: "Monitoring", artists: [{ name: "DECO*27" }], durationSeconds: 177,
      }] }],
    });
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request("https://addon.example/search?q=Monitoring"),
      { MUZO_API_KEY: "test-muzo-key" },
    );
    assert.equal(response.status, 200);
    const body = await response.json() as { tracks: Array<{ title: string; artist: string }> };
    assert.equal(body.tracks.length, 1);
    assert.equal(body.tracks[0]?.title, "Monitoring");
    assert.equal(body.tracks[0]?.artist, "DECO*27");
    assert.equal(requested.filter(value => value === "data.kouzu.in/api/v1/ytm/search").length, 1);
    assert.equal(requested.length, 5, "one search round should fan out once to each enabled provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("root Muzo audio Range requests do not repeat the FLAC probe", async () => {
  const originalFetch = globalThis.fetch;
  let probeCount = 0;
  let audioRange = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "data.kouzu.in" && url.pathname === "/api/v1/ytm/search") {
      return Response.json({ sections: [{ title: "Songs", items: [{
        type: "song", id: "OjoLYGcbJcI", videoId: "OjoLYGcbJcI",
        title: "Monitoring", artists: [{ name: "DECO*27" }], durationSeconds: 177,
      }] }] });
    }
    if (url.hostname === "data.kouzu.in" && url.pathname === "/api/v1/stream/lossless")
      return Response.json({ format: "flac", url: "https://cdn.muzo.example/monitoring.flac" });
    if (url.hostname === "cdn.muzo.example") {
      const range = new Headers(init?.headers).get("Range");
      if (range === "bytes=0-3") {
        probeCount++;
        return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
          status: 206, headers: { "Content-Range": "bytes 0-3/1000000", "Content-Length": "4" },
        });
      }
      audioRange = range ?? "";
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206, headers: { "Content-Range": "bytes 100-103/1000000", "Content-Length": "4", "Accept-Ranges": "bytes" },
      });
    }
    throw new Error("Unexpected request: " + url);
  }) as typeof fetch;

  try {
    const search = await worker.fetch(new Request("https://addon.example/search?q=Monitoring"), { MUZO_API_KEY: "test-muzo-key" });
    const body = await search.json() as { tracks: Array<{ id: string }> };
    const id = body.tracks[0]!.id;
    const stream = await worker.fetch(new Request("https://addon.example/stream/" + encodeURIComponent(id)), { MUZO_API_KEY: "test-muzo-key" });
    assert.equal(stream.status, 200);
    assert.equal(probeCount, 1, "one FLAC probe during stream resolution");
    const rendition = await stream.json() as { url: string };
    const audio = await worker.fetch(new Request(rendition.url, { headers: { Range: "bytes=100-103" } }), { MUZO_API_KEY: "test-muzo-key" });
    assert.equal(audio.status, 206);
    assert.equal(probeCount, 1, "audio proxy must not probe FLAC again");
    assert.equal(audioRange, "bytes=100-103");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("Kugou audio proxy reuses the exact FLAC URL resolved by /stream", async () => {
  const originalFetch = globalThis.fetch;
  const resourceHash = "0123456789abcdef0123456789abcdef";
  const sqhash = "abcdef0123456789abcdef0123456789";
  const upstreamId = ["kugou", resourceHash, sqhash, "180", "123", "456"].join(":");
  const id = normalizeTrack({ upstreamId, title: "Kugou ticket test", artist: "Test Artist", duration: 180 }).id;
  const flac = new Uint8Array(42);
  flac.set([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22]);
  const packed = (44100n << 44n) | (15n << 36n) | (44100n * 180n);
  for (let i = 0; i < 8; i++) flac[18 + i] = Number((packed >> BigInt(56 - i * 8)) & 0xffn);
  let resolverCalls = 0;
  let resolverCallsAfterStream = -1;
  let audioRange = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "yy.kxwa.top") {
      resolverCalls++;
      assert.equal(url.pathname, "/lx/api/");
      assert.equal(url.searchParams.get("source"), "kg");
      assert.equal(url.searchParams.get("songmid"), resourceHash);
      return Response.json({ url: "https://cdn.kugou.com/test-track.flac" });
    }
    if (url.hostname === "cdn.kugou.com") {
      const headers = new Headers(init?.headers);
      const range = headers.get("Range") ?? "";
      if (range === "bytes=0-41") {
        return new Response(flac, {
          status: 206,
          headers: { "Content-Range": "bytes 0-41/10000000", "Content-Length": "42", "Content-Type": "audio/flac" },
        });
      }
      audioRange = range;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: {
          "Content-Range": "bytes 100-103/10000000",
          "Content-Length": "4",
          "Content-Type": "audio/mpeg", // Deliberately incorrect CDN MIME; bytes were FLAC-probed.
          "Accept-Ranges": "bytes",
        },
      });
    }
    if (url.hostname === "musicapi.haitangw.net" || url.hostname === "music.haitangw.cc" ||
        url.hostname === "cocodownloader.markqq.com" || url.hostname === "api.chksz.com" ||
        url.hostname === "api.baka.plus") {
      return new Response("not found", { status: 404 });
    }
    throw new Error("Unexpected Kugou request: " + url);
  }) as typeof fetch;

  try {
    const streamResponse = await worker.fetch(
      new Request("https://addon.example/t/stream/" + encodeURIComponent(id) + "?quality=lossless"),
      {},
    );
    assert.equal(streamResponse.status, 200);
    const rendition = await streamResponse.json() as { url: string; format: string };
    assert.equal(rendition.format, "flac");
    assert.match(rendition.url, /\/t\/audio\//);
    assert.match(rendition.url, /ticket=/);
    assert.ok(resolverCalls > 0, "Kugou resolver should run during /stream");
    resolverCallsAfterStream = resolverCalls;

    const audio = await worker.fetch(
      new Request(rendition.url, { headers: { Range: "bytes=100-103" } }),
      {},
    );
    assert.equal(audio.status, 206);
    assert.equal(audio.headers.get("Content-Type"), "audio/flac");
    assert.equal(audio.headers.get("Content-Range"), "bytes 100-103/10000000");
    assert.equal(audioRange, "bytes=100-103");
    assert.equal(resolverCalls, resolverCallsAfterStream, "audio proxy must reuse the signed resolved URL instead of resolving Kugou again");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("root Echo route reuses the resolved Kugou FLAC URL for Range playback", async () => {
  const originalFetch = globalThis.fetch;
  const resourceHash = "0123456789abcdef0123456789abcdef";
  const sqhash = "abcdef0123456789abcdef0123456789";
  const kugouId = ["kugou", resourceHash, sqhash, "180", "123", "456"].join(":");
  const primaryId = "primary1_" + Buffer.from(JSON.stringify({
    source: "kugou", id: kugouId, title: "Root Kugou ticket test", artist: "Test Artist", duration: 180,
  })).toString("base64url");
  const id = normalizeTrack({ upstreamId: primaryId, title: "Root Kugou ticket test", artist: "Test Artist", duration: 180 }).id;
  const flac = new Uint8Array(42);
  flac.set([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22]);
  const packed = (44100n << 44n) | (15n << 36n) | (44100n * 180n);
  for (let i = 0; i < 8; i++) flac[18 + i] = Number((packed >> BigInt(56 - i * 8)) & 0xffn);
  let resolverCalls = 0;
  let audioRange = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "yy.kxwa.top") {
      resolverCalls++;
      assert.equal(url.searchParams.get("source"), "kg");
      assert.equal(url.searchParams.get("songmid"), resourceHash);
      return Response.json({ url: "https://cdn.kugou.com/root-track.flac" });
    }
    if (url.hostname === "cdn.kugou.com") {
      const range = new Headers(init?.headers).get("Range") ?? "";
      if (range === "bytes=0-41") return new Response(flac, {
        status: 206,
        headers: { "Content-Range": "bytes 0-41/10000000", "Content-Length": "42", "Content-Type": "audio/flac" },
      });
      audioRange = range;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: { "Content-Range": "bytes 100-103/10000000", "Content-Length": "4", "Content-Type": "audio/mpeg", "Accept-Ranges": "bytes" },
      });
    }
    if (url.hostname === "musicapi.haitangw.net" || url.hostname === "music.haitangw.cc" ||
        url.hostname === "cocodownloader.markqq.com" || url.hostname === "api.chksz.com" ||
        url.hostname === "api.baka.plus") return new Response("not found", { status: 404 });
    throw new Error("Unexpected root Kugou request: " + url);
  }) as typeof fetch;

  try {
    const streamResponse = await worker.fetch(
      new Request("https://addon.example/stream/" + encodeURIComponent(id) + "?quality=lossless"), {},
    );
    assert.equal(streamResponse.status, 200);
    const rendition = await streamResponse.json() as { url: string; format: string };
    assert.equal(rendition.format, "flac");
    assert.match(rendition.url, /\/audio\//);
    assert.match(rendition.url, /ticket=/);
    const resolverCallsAfterStream = resolverCalls;
    assert.ok(resolverCallsAfterStream > 0);

    const audio = await worker.fetch(
      new Request(rendition.url, { headers: { Range: "bytes=100-103" } }), {},
    );
    assert.equal(audio.status, 206);
    assert.equal(audio.headers.get("Content-Type"), "audio/flac");
    assert.equal(audio.headers.get("Content-Range"), "bytes 100-103/10000000");
    assert.equal(audioRange, "bytes=100-103");
    assert.equal(resolverCalls, resolverCallsAfterStream);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("root audio proxy resolves the exact NetEase fallback selected during playback", async () => {
  const originalFetch = globalThis.fetch;
  const upstreamId = "primary1_" + Buffer.from(JSON.stringify({
    source: "netease", id: "416892104", title: "Aria Math", artist: "C418", duration: 311,
  })).toString("base64url");
  const id = normalizeTrack({ upstreamId, title: "Aria Math", artist: "C418" }).id;
  const ranges: string[] = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === "api.qijieya.cn") {
      assert.equal(url.searchParams.get("server"), "netease");
      assert.equal(url.searchParams.get("type"), "url");
      assert.equal(url.searchParams.get("id"), "416892104");
      return new Response(null, { status: 302, headers: { Location: "https://m701.music.126.net/aria-math.flac" } });
    }
    assert.equal(url.hostname, "m701.music.126.net");
    ranges.push(headers.get("Range") ?? "");
    return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00]), {
      status: 206,
      headers: { "Content-Type": "audio/flac", "Content-Range": "bytes 0-5/1000", "Accept-Ranges": "bytes" },
    });
  }) as typeof fetch;

  try {
    const response = await worker.fetch(
      new Request("https://addon.example/audio/" + encodeURIComponent(id), { headers: { Range: "bytes=0-5" } }),
      { MUZO_API_KEY: "test-muzo-key" },
    );
    assert.equal(response.status, 206);
    assert.equal(response.headers.get("Content-Type"), "audio/flac");
    assert.ok(ranges.includes("bytes=0-15"), "NetEase FLAC probe should run");
    assert.ok(ranges.includes("bytes=0-5"), "client Range should reach the selected NetEase stream");
  } finally { globalThis.fetch = originalFetch; }
});

test("root Echo playback keeps the exact NetEase fallback selected by /stream", async () => {
  const originalFetch = globalThis.fetch;
  const selectedPayload = {
    source: "netease", id: "416892104", title: "Aria Math", artist: "C418", duration: 311,
  };
  const selectedUpstreamId = "primary1_" + Buffer.from(JSON.stringify(selectedPayload)).toString("base64url");
  const originalPayload = {
    source: "joox", id: "joox:joox-aria-math", title: "Aria Math", artist: "C418", duration: 311,
    fallbacks: [selectedPayload],
  };
  const id = normalizeTrack({
    upstreamId: "primary1_" + Buffer.from(JSON.stringify(originalPayload)).toString("base64url"),
    title: "Aria Math", artist: "C418", duration: 311,
  }).id;
  let jooxResolutions = 0;
  let neteaseResolutions = 0;
  let probeRequests = 0;
  let playerRange = "";

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === "music-api.gdstudio.xyz") {
      jooxResolutions++;
      assert.equal(url.searchParams.get("source"), "joox");
      return Response.json({});
    }
    if (url.hostname === "api.qijieya.cn") {
      neteaseResolutions++;
      assert.equal(url.searchParams.get("server"), "netease");
      assert.equal(url.searchParams.get("type"), "url");
      assert.equal(url.searchParams.get("id"), selectedPayload.id);
      return new Response(null, {
        status: 302, headers: { Location: "https://m701.music.126.net/aria-math-selected.flac" },
      });
    }
    if (url.hostname === "m701.music.126.net") {
      const range = headers.get("Range") ?? "";
      if (range === "bytes=0-15") {
        probeRequests++;
        return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00]), {
          status: 206,
          headers: { "Content-Type": "audio/flac", "Content-Range": "bytes 0-5/1000000", "Accept-Ranges": "bytes" },
        });
      }
      playerRange = range;
      return new Response(new Uint8Array([1, 2, 3, 4]), {
        status: 206,
        headers: { "Content-Type": "audio/flac", "Content-Range": "bytes 100-103/1000000", "Accept-Ranges": "bytes" },
      });
    }
    throw new Error("Unexpected playback request: " + url);
  }) as typeof fetch;

  try {
    const streamResponse = await worker.fetch(
      new Request("https://addon.example/stream/" + encodeURIComponent(id) + "?quality=lossless"),
      {},
    );
    assert.equal(streamResponse.status, 200);
    const rendition = await streamResponse.json() as { url: string; format: string };
    assert.equal(rendition.format, "flac");
    const audioUrl = new URL(rendition.url);
    assert.match(audioUrl.pathname, /\/audio\//);
    assert.ok(audioUrl.searchParams.has("ticket"), "NetEase fallback must carry the exact resolved URL ticket");
    const audioId = decodeURIComponent(audioUrl.pathname.split("/").pop() ?? "");
    const expectedId = normalizeTrack({
      upstreamId: selectedUpstreamId, title: "Aria Math", artist: "C418", duration: 311,
    }).id;
    assert.equal(audioId, expectedId, "audio URL must identify the selected NetEase fallback, not the original JOOX result");

    const countsAfterStream = { jooxResolutions, neteaseResolutions, probeRequests };
    const audio = await worker.fetch(
      new Request(rendition.url, { headers: { Range: "bytes=100-103" } }),
      {},
    );
    assert.equal(audio.status, 206);
    assert.equal(audio.headers.get("Content-Type"), "audio/flac");
    assert.equal(playerRange, "bytes=100-103");
    assert.deepEqual({ jooxResolutions, neteaseResolutions, probeRequests }, countsAfterStream,
      "the audio request must reuse the signed URL from /stream and must not resolve another provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("root JOOX result keeps its browser-selected track and exact stream through /audio", async () => {
  const originalFetch = globalThis.fetch;
  const primaryId = "primary1_" + Buffer.from(JSON.stringify({
    source: "joox", id: "joox:joox-aria-math", title: "Aria Math", artist: "C418", duration: 311,
    fallbacks: [{ source: "netease", id: "416892104", title: "Aria Math", artist: "C418", duration: 311 }],
  })).toString("base64url");
  const id = normalizeTrack({ upstreamId: primaryId, title: "Aria Math", artist: "C418", duration: 311 }).id;
  let jooxResolveCalls = 0;
  let neteaseResolveCalls = 0;
  let audioRange = "";
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === "music-api.gdstudio.xyz") {
      jooxResolveCalls++;
      assert.equal(url.searchParams.get("source"), "joox");
      return Response.json({ url: "https://cdn.joox.com/aria-math.flac", br: 1411 });
    }
    if (url.hostname === "cdn.joox.com") {
      audioRange = new Headers(init?.headers).get("Range") ?? "";
      return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 1, 2, 3, 4]), {
        status: 206,
        headers: { "Content-Type": "audio/mpeg", "Content-Range": "bytes 0-7/1000000", "Accept-Ranges": "bytes" },
      });
    }
    if (url.hostname === "api.qijieya.cn") {
      neteaseResolveCalls++;
      return new Response(null, { status: 302, headers: { Location: "https://m701.music.126.net/other-aria-math.flac" } });
    }
    throw new Error("Unexpected request: " + url);
  }) as typeof fetch;

  try {
    const streamResponse = await worker.fetch(
      new Request("https://addon.example/stream/" + encodeURIComponent(id) + "?quality=lossless"), {},
    );
    assert.equal(streamResponse.status, 200);
    const rendition = await streamResponse.json() as { url: string; format: string };
    assert.equal(rendition.format, "flac");
    const audioUrl = new URL(rendition.url);
    assert.match(audioUrl.pathname, /\/audio\//);
    assert.ok(audioUrl.searchParams.has("ticket"));
    const selectedId = decodeURIComponent(audioUrl.pathname.split("/").pop() ?? "");
    assert.equal(selectedId, id, "the browser's first JOOX result ID must remain the selected playback ID");

    const callsAfterStream = { jooxResolveCalls, neteaseResolveCalls };
    const audio = await worker.fetch(
      new Request(rendition.url, { headers: { Range: "bytes=0-7" } }), {},
    );
    assert.equal(audio.status, 206);
    assert.equal(audio.headers.get("Content-Type"), "audio/flac");
    assert.equal(audioRange, "bytes=0-7");
    assert.deepEqual({ jooxResolveCalls, neteaseResolveCalls }, callsAfterStream,
      "/audio must not re-index or switch to another provider after /stream selected the browser result");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("root Muzo playback keeps the exact selected browser candidate and resolved FLAC URL", async () => {
  const originalFetch = globalThis.fetch;
  const primaryId = "primary1_" + Buffer.from(JSON.stringify({
    source: "muzo", id: "muzo:abcdefghijk", title: "Aria Math", artist: "C418", duration: 311,
    fallbacks: [{ source: "netease", id: "416892104", title: "Aria Math", artist: "C418", duration: 311 }],
  })).toString("base64url");
  const id = normalizeTrack({ upstreamId: primaryId, title: "Aria Math", artist: "C418" }).id;
  let muzoResolveCalls = 0;
  let neteaseResolveCalls = 0;
  const cdnRanges: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    if (url.hostname === "data.kouzu.in" && url.pathname === "/api/v1/stream/lossless") {
      muzoResolveCalls++;
      assert.equal(url.searchParams.get("id"), "abcdefghijk");
      return Response.json({ format: "flac", url: "https://cdn.muzo.example/aria-math-original.flac" });
    }
    if (url.hostname === "cdn.muzo.example") {
      const range = headers.get("Range") ?? "";
      cdnRanges.push(range);
      return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0]), {
        status: 206,
        headers: {
          "Content-Type": "audio/flac",
          "Content-Range": range === "bytes=0-3" ? "bytes 0-3/1000000" : "bytes 0-7/1000000",
          "Accept-Ranges": "bytes",
        },
      });
    }
    if (url.hostname === "api.qijieya.cn") {
      neteaseResolveCalls++;
      throw new Error("NetEase fallback must not be resolved for a selected Muzo result");
    }
    throw new Error("Unexpected request: " + url);
  }) as typeof fetch;

  try {
    const streamResponse = await worker.fetch(
      new Request("https://addon.example/stream/" + encodeURIComponent(id) + "?quality=lossless"),
      { MUZO_API_KEY: "test-muzo-key" },
    );
    assert.equal(streamResponse.status, 200);
    const rendition = await streamResponse.json() as { url: string; format: string };
    assert.equal(rendition.format, "flac");
    const audioUrl = new URL(rendition.url);
    assert.ok(audioUrl.searchParams.has("ticket"), "Muzo must receive a signed exact-URL ticket");
    assert.equal(decodeURIComponent(audioUrl.pathname.split("/").pop() ?? ""), id);

    const audioResponse = await worker.fetch(
      new Request(rendition.url, { headers: { Range: "bytes=0-7" } }),
      { MUZO_API_KEY: "test-muzo-key" },
    );
    assert.equal(audioResponse.status, 206);
    assert.equal(audioResponse.headers.get("Content-Type"), "audio/flac");
    assert.equal(muzoResolveCalls, 1, "Muzo must not resolve the track again during /audio");
    assert.equal(neteaseResolveCalls, 0, "playback must not switch to a cross-provider fallback");
    assert.deepEqual(cdnRanges, ["bytes=0-3", "bytes=0-7"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
