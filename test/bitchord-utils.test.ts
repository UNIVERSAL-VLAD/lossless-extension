import test from "node:test";
import assert from "node:assert/strict";
import { parseFlacStreamInfo, estimateBitrateKbps } from "../src/bitchord/flac.js";
import { parseByteRangeHeader, parseContentRangeHeader } from "../src/bitchord/range.js";
import { scoreTrackMatch } from "../src/bitchord/matching.js";
import worker from "../src/worker.js";
import { SourceHealthRegistry } from "../src/bitchord/health.js";

function flacHeader(sampleRate = 44100, channels = 2, bitDepth = 16, durationSeconds = 120): Uint8Array {
  const bytes = new Uint8Array(42);
  bytes.set([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22]);
  const totalSamples = BigInt(sampleRate * durationSeconds);
  const packed = (BigInt(sampleRate) << 44n)
    | (BigInt(channels - 1) << 41n)
    | (BigInt(bitDepth - 1) << 36n)
    | totalSamples;
  new DataView(bytes.buffer).setBigUint64(18, packed);
  return bytes;
}

test("FLAC STREAMINFO reports true codec properties", () => {
  const info = parseFlacStreamInfo(flacHeader(96000, 2, 24, 180), 18_000_000);
  assert.equal(info?.codec, "flac");
  assert.equal(info?.sampleRate, 96000);
  assert.equal(info?.bitDepth, 24);
  assert.equal(info?.channels, 2);
  assert.equal(info?.durationSeconds, 180);
  assert.equal(info?.isHiRes, true);
  assert.equal(info?.isLossless, true);
});

test("FLAC parser rejects non-FLAC and truncated headers", () => {
  assert.equal(parseFlacStreamInfo(new Uint8Array(30)), null);
  assert.equal(parseFlacStreamInfo(flacHeader().subarray(0, 20)), null);
});

test("bitrate estimate rejects invalid inputs", () => {
  assert.equal(estimateBitrateKbps(0, 120), undefined);
  assert.equal(estimateBitrateKbps(1_200_000, 60), 160);
});

test("byte ranges handle closed, open-ended, and suffix forms", () => {
  assert.deepEqual(parseByteRangeHeader("bytes=10-19", 100), { partial: true, openEnded: false, start: 10, end: 19 });
  assert.deepEqual(parseByteRangeHeader("bytes=90-", 100), { partial: true, openEnded: true, start: 90, end: 99 });
  assert.deepEqual(parseByteRangeHeader("bytes=-10", 100), { partial: true, openEnded: true, start: 90, end: 99 });
});

test("invalid and multi-range requests are handled safely", () => {
  assert.deepEqual(parseByteRangeHeader("bytes=100-101", 100), { invalid: true });
  assert.deepEqual(parseByteRangeHeader("bytes=0-1,4-5", 100), { partial: false, openEnded: true, start: 0, end: 99 });
  assert.equal(parseContentRangeHeader("bytes 0-99/100")?.total, 100);
  assert.equal(parseContentRangeHeader("items 0-99/100"), null);
});

test("matching ranks exact title and artist above unrelated candidates", () => {
  const target = { title: "Instant Crush", artist: "Daft Punk" };
  const exact = scoreTrackMatch({ title: "Instant Crush", artist: "Daft Punk" }, target);
  const wrong = scoreTrackMatch({ title: "Random Song", artist: "Unknown Artist" }, target);
  assert.ok(exact > wrong);
});

test("matching penalizes instrumental and karaoke variants when not requested", () => {
  const target = { title: "Instant Crush", artist: "Daft Punk" };
  const studio = scoreTrackMatch({ title: "Instant Crush", artist: "Daft Punk" }, target);
  const karaoke = scoreTrackMatch({ title: "Instant Crush Karaoke", artist: "Daft Punk" }, target);
  assert.ok(studio > karaoke);
});

test("independent BitChord utilities are exposed on separate letter routes", async () => {
  const bytes = flacHeader(44100, 2, 16, 120);
  const encoded = btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  const flacResponse = await worker.fetch(new Request(`https://worker.example/o/inspect?data=${encoded}&size=12000000`), {});
  assert.equal(flacResponse.status, 200);
  assert.equal((await flacResponse.json() as { info: { codec: string } }).info.codec, "flac");

  const rangeResponse = await worker.fetch(new Request("https://worker.example/p/range?size=100&range=bytes%3D10-19"), {});
  assert.equal(rangeResponse.status, 200);
  assert.deepEqual((await rangeResponse.json() as { range: unknown }).range, { partial: true, openEnded: false, start: 10, end: 19 });

  const scoreResponse = await worker.fetch(new Request("https://worker.example/q/score?candidateTitle=Instant%20Crush&candidateArtist=Daft%20Punk&title=Instant%20Crush&artist=Daft%20Punk"), {});
  assert.equal(scoreResponse.status, 200);
  assert.ok(((await scoreResponse.json()) as { score: number }).score > 0);
});

test("source health EWMA opens and recovers its circuit breaker", () => {
  const health = new SourceHealthRegistry();
  health.record("provider-a", 500, false, 503, "search", 1_000);
  health.record("provider-a", 700, false, 503, "search", 2_000);
  health.record("provider-a", 900, false, 503, "search", 3_000);
  assert.equal(health.isOpen("provider-a", 3_001), true);
  assert.equal(health.snapshot("provider-a", 3_001)[0]?.circuitOpen, true);
  assert.equal(health.isOpen("provider-a", 63_001), false);
});

test("rate-limited sources receive a shorter cooldown", () => {
  const health = new SourceHealthRegistry();
  health.record("provider-b", 100, false, 429, "stream", 10_000);
  health.record("provider-b", 100, false, 429, "stream", 10_100);
  assert.equal(health.isOpen("provider-b", 10_101), true);
  assert.equal(health.isOpen("provider-b", 30_101), false);
});

test("health metrics are exposed on their own /r route", async () => {
  const response = await worker.fetch(new Request("https://worker.example/r/health"), {});
  assert.equal(response.status, 200);
  const body = await response.json() as { sources: unknown[] };
  assert.ok(Array.isArray(body.sources));
});
