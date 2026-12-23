import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import worker from "../src/worker.js";
import { publicId } from "../src/normalize.js";

const FLAC = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0]);
// Keys that older versions of this public repository contained.
const PUBLISHED_KEYS = ["lossless-extension-track-id-v1", "lossless-extension-kuwo-audio-v1"];
const id = publicId({ title: "Halo", upstreamId: "primary1_" + Buffer.from(JSON.stringify({
  source: "netease", id: "5", title: "Halo", artist: "Beyoncé",
})).toString("base64url") });

function ticket(url: string, key: string): string {
  const payload = Buffer.from(JSON.stringify({ url, format: "flac", trackId: id, expiresAt: Date.now() + 60_000 })).toString("base64url");
  return payload + "." + createHmac("sha256", key).update(payload).digest("base64url").slice(0, 32);
}

/** Runs with only the NetEase resolver and its CDN reachable, and lists the requested hosts. */
async function withNetEase(run: (hosts: string[]) => Promise<void>) {
  const original = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === "api.qijieya.cn")
      return new Response(null, { status: 302, headers: { Location: "https://m1.music.126.net/song.flac" } });
    return new Response(FLAC, { status: 206, headers: { "Content-Type": "audio/flac", "Content-Range": "bytes 0-7/1000" } });
  }) as typeof fetch;
  try { await run(hosts); } finally { globalThis.fetch = original; }
}

const play = (url: string, env: Record<string, string>) =>
  worker.fetch(new Request(url, { headers: { Range: "bytes=0-7" } }), env);

for (const env of [{ MUZO_API_KEY: "muzo_live_forged" }, {}] as Array<Record<string, string>>) {
  const setup = env.MUZO_API_KEY ? "with a Muzo key" : "without a Muzo key";

  test("a link signed with a published key never reaches another site, " + setup, async () => {
    for (const key of PUBLISHED_KEYS) await withNetEase(async hosts => {
      const response = await play(`https://x.example/audio/${id}?ticket=${ticket("https://attacker.example/file.flac", key)}`, env);
      assert.ok(!hosts.includes("attacker.example"));
      // The forged part is ignored and the real track is played instead.
      assert.equal(response.status, 206);
      assert.ok(hosts.includes("m1.music.126.net"));
    });
  });

  test("a link made by /stream plays without a second lookup, " + setup, async () => {
    await withNetEase(async hosts => {
      const stream = await (await worker.fetch(new Request("https://x.example/stream/" + id), env)).json() as { url: string };
      hosts.length = 0;
      assert.equal((await play(stream.url, env)).status, 206);
      assert.deepEqual(hosts, ["m1.music.126.net"]);
    });
  });
}

test("a link signed by a server with another Muzo key is looked up again", async () => {
  await withNetEase(async hosts => {
    const stream = await (await worker.fetch(new Request("https://x.example/stream/" + id), { MUZO_API_KEY: "first" })).json() as { url: string };
    hosts.length = 0;
    assert.equal((await play(stream.url, { MUZO_API_KEY: "second" })).status, 206);
    assert.ok(hosts.includes("api.qijieya.cn"));
  });
});
