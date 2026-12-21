import test from "node:test";
import assert from "node:assert/strict";
import { loadConfig } from "../src/config.js";
import { PrimaryFallbackProvider } from "../src/providers/primary-fallback.js";

test("root playback falls through to the next provider only for the same recording", async () => {
  const provider = new PrimaryFallbackProvider(loadConfig({}));
  const calls: string[] = [];
  const internals = provider as unknown as {
    muzo: { search: () => Promise<any[]>; getStream: () => Promise<any> };
    kuwo: { search: () => Promise<any[]>; getStream: () => Promise<any> };
    kugou: { search: () => Promise<any[]>; getStream: () => Promise<any> };
    netease: { search: () => Promise<any[]>; getStream: () => Promise<any> };
    joox: { search: () => Promise<any[]>; getStream: () => Promise<any> };
  };

  internals.muzo = {
    search: async () => [{ upstreamId: "muzo:video123456", title: "Distress", artist: "Yowane", duration: 142 }],
    getStream: async () => { calls.push("muzo"); throw new Error("MUZO_HTTP_404"); },
  };
  internals.kuwo = {
    search: async () => [{ upstreamId: "kuwo:dc-1:rid-1:142", title: "Distress", artist: "Yowane, Kasane Teto", duration: 142 }],
    getStream: async () => {
      calls.push("kuwo");
      return { url: "https://kwcdn.kuwo.cn/distress.flac", format: "flac", codec: "flac" };
    },
  };
  internals.kugou = { search: async () => [], getStream: async () => null };
  internals.netease = { search: async () => [], getStream: async () => null };
  internals.joox = { search: async () => [], getStream: async () => null };

  const results = await provider.search("Distress Yowane", "LOSSLESS", "auto");
  assert.equal(results.length, 2);

  const firstPayload = JSON.parse(Buffer.from(results[0]!.upstreamId.slice("primary1_".length), "base64url").toString("utf8"));
  assert.equal(firstPayload.source, "muzo");
  assert.equal(firstPayload.fallbacks.length, 1);
  assert.equal(firstPayload.fallbacks[0].source, "kuwo");

  const resolved = await provider.getStreamWithFallback(results[0]!.upstreamId, "LOSSLESS", "auto");
  assert.ok(resolved);
  assert.equal(resolved.stream.format, "flac");
  const actualPayload = JSON.parse(Buffer.from(resolved.upstreamId.slice("primary1_".length), "base64url").toString("utf8"));
  assert.equal(actualPayload.source, "kuwo");
  assert.deepEqual(calls, ["muzo", "kuwo"]);
});

test("root playback does not fall back to a different title or artist", async () => {
  const provider = new PrimaryFallbackProvider(loadConfig({}));
  const internals = provider as unknown as {
    muzo: { search: () => Promise<any[]> };
    kuwo: { search: () => Promise<any[]> };
    kugou: { search: () => Promise<any[]> };
    netease: { search: () => Promise<any[]> };
    joox: { search: () => Promise<any[]> };
  };
  internals.muzo = { search: async () => [{ upstreamId: "muzo:video123456", title: "Distress", artist: "Yowane", duration: 142 }] };
  internals.kuwo = { search: async () => [{ upstreamId: "kuwo:wrong", title: "Distress (Remix)", artist: "Yowane", duration: 142 }] };
  internals.kugou = { search: async () => [] };
  internals.netease = { search: async () => [] };
  internals.joox = { search: async () => [] };

  const [first] = await provider.search("Distress Yowane", "LOSSLESS", "auto");
  const payload = JSON.parse(Buffer.from(first!.upstreamId.slice("primary1_".length), "base64url").toString("utf8"));
  assert.deepEqual(payload.fallbacks, []);
});

test("root search links C418 and Daniel Rosenfeld results as the same artist", async () => {
  const provider = new PrimaryFallbackProvider(loadConfig({}));
  const internals = provider as unknown as {
    muzo: { search: () => Promise<any[]> };
    kuwo: { search: () => Promise<any[]> };
    kugou: { search: () => Promise<any[]> };
    netease: { search: () => Promise<any[]> };
    joox: { search: () => Promise<any[]> };
  };
  internals.muzo = {
    search: async () => [{ upstreamId: "muzo:aria-math", title: "Aria Math", artist: "C418", duration: 234 }],
  };
  internals.kuwo = {
    search: async () => [{ upstreamId: "kuwo:aria-math", title: "Aria Math", artist: "Daniel Rosenfeld", duration: 235 }],
  };
  internals.kugou = { search: async () => [] };
  internals.netease = { search: async () => [] };
  internals.joox = { search: async () => [] };

  const results = await provider.search("Aria Math C418", "LOSSLESS", "auto");
  assert.equal(results.length, 2);
  const payload = JSON.parse(Buffer.from(results[0]!.upstreamId.slice("primary1_".length), "base64url").toString("utf8"));
  assert.equal(payload.fallbacks.length, 1);
  assert.equal(payload.fallbacks[0].source, "kuwo");
  assert.equal(payload.fallbacks[0].artist, "Daniel Rosenfeld");
});
