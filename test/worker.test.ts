import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { normalizeTrack } from "../src/normalize.js";

test("Monochrome stream uses the Worker FLAC proxy and preserves byte ranges", async () => {
  const originalFetch = globalThis.fetch;
  const id = normalizeTrack({ upstreamId: "123456789", title: "Test track" }).id;
  let receivedRange: string | null = null;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, "tracks.monochrome.st");
    assert.equal(url.pathname, "/track/123456789");
    receivedRange = new Headers(init?.headers).get("Range");
    return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
      status: 206,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Length": "4",
        "Content-Range": "bytes 0-3/4",
        "Accept-Ranges": "bytes",
      },
    });
  }) as typeof fetch;

  try {
    const streamResponse = await worker.fetch(
      new Request(`https://addon.example/stream/${encodeURIComponent(id)}?quality=lossless`),
      {},
    );
    assert.equal(streamResponse.status, 200);
    const stream = await streamResponse.json() as { url: string; format: string };
    assert.equal(stream.format, "flac");
    assert.equal(new URL(stream.url).pathname, `/audio/${id}`);

    const audioResponse = await worker.fetch(
      new Request(stream.url, { headers: { Range: "bytes=0-3" } }),
      {},
    );
    assert.equal(audioResponse.status, 206);
    assert.equal(audioResponse.headers.get("Content-Type"), "audio/flac");
    assert.equal(audioResponse.headers.get("Content-Range"), "bytes 0-3/4");
    assert.equal(audioResponse.headers.get("Accept-Ranges"), "bytes");
    assert.equal(receivedRange, "bytes=0-3");
    assert.deepEqual([...new Uint8Array(await audioResponse.arrayBuffer())], [0x66, 0x4c, 0x61, 0x43]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("NetEase route root and manifest are available while removed providers stay unavailable", async () => {
  const root = await worker.fetch(new Request("https://addon.example/g"), {});
  assert.equal(root.status, 200);
  const manifest = await root.json() as { id: string; name: string };
  assert.equal(manifest.id, "com.EchoMusic.qobuz.netease");
  assert.equal(manifest.name, "NetEase Lossless Test");

  const rootSlash = await worker.fetch(new Request("https://addon.example/g/"), {});
  assert.equal(rootSlash.status, 200);

  const oldRoute = await worker.fetch(new Request("https://addon.example/a/manifest.json"), {});
  assert.equal(oldRoute.status, 404);
});


test("NetEase stream uses a no-store Worker proxy and preserves byte ranges", async () => {
  const originalFetch = globalThis.fetch;
  const id = normalizeTrack({ upstreamId: "123456", title: "NetEase test track" }).id;
  const requests: Array<{ host: string; range: string | null }> = [];

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const range = new Headers(init?.headers).get("Range");
    requests.push({ host: url.hostname, range });

    if (url.hostname === "meting.naihee.com") {
      assert.equal(url.searchParams.get("type"), "url");
      assert.equal(url.searchParams.get("id"), "123456");
      assert.equal(url.searchParams.get("br"), "2000");
      return new Response(null, {
        status: 302,
        headers: { Location: "https://m801.music.126.net/test-track.flac" },
      });
    }

    assert.equal(url.hostname, "m801.music.126.net");
    return new Response(new Uint8Array([0x66, 0x4c, 0x61, 0x43]), {
      status: 206,
      headers: {
        "Content-Type": "audio/flac",
        "Content-Length": "4",
        "Content-Range": "bytes 0-3/1000",
        "Accept-Ranges": "bytes",
      },
    });
  }) as typeof fetch;

  try {
    const streamResponse = await worker.fetch(
      new Request(`https://addon.example/g/stream/${encodeURIComponent(id)}?quality=lossless`),
      {},
    );
    assert.equal(streamResponse.status, 200);
    assert.match(streamResponse.headers.get("Cache-Control") ?? "", /no-store/);
    const stream = await streamResponse.json() as { url: string; format: string; codec: string };
    assert.equal(stream.format, "flac");
    assert.equal(stream.codec, "flac");
    assert.equal(new URL(stream.url).pathname, `/g/audio/${id}`);

    const audioResponse = await worker.fetch(
      new Request(stream.url, { headers: { Range: "bytes=0-3" } }),
      {},
    );
    assert.equal(audioResponse.status, 206);
    assert.equal(audioResponse.headers.get("Content-Type"), "audio/flac");
    assert.equal(audioResponse.headers.get("Content-Range"), "bytes 0-3/1000");
    assert.equal(audioResponse.headers.get("Accept-Ranges"), "bytes");
    assert.match(audioResponse.headers.get("Cache-Control") ?? "", /no-store/);
    assert.deepEqual([...new Uint8Array(await audioResponse.arrayBuffer())], [0x66, 0x4c, 0x61, 0x43]);
    assert.equal(requests.filter(item => item.host === "meting.naihee.com").length, 2);
    assert.ok(requests.some(item => item.host === "m801.music.126.net" && item.range === "bytes=0-3"));
  } finally {
    globalThis.fetch = originalFetch;
  }
});
