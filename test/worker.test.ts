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
