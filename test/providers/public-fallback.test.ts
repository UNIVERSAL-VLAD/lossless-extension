import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicFallbackProvider } from '../../src/providers/public-fallback.js';
import type { Config } from '../../src/config.js';
const config = { requestTimeoutMs: 1000, qobuzMirrorBaseUrl: 'https://qobuz.test/a', neteaseBaseUrl: 'https://meting.test/meting/' } as Config;

test('search aggregates all public fallback providers', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'arcod.xyz') return Response.json({ success: true, data: { tracks: { items: [{ id: 101, title: 'Track', performer: { name: 'Artist' }, album: { title: 'Album' }, duration: 180 }] } } });
    if (url.hostname === 'meting.test') return Response.json([{ name: 'Track', artist: ['Artist'], album: 'Album', url: 'https://meting.test/url?id=202' }]);
    if (url.hostname === 'qobuz.test') return Response.json({ tracks: [{ id: '303', title: 'Track', artist: 'Artist', album: 'Album', duration: 180 }] });
    if (url.hostname === 'tracks.monochrome.st') return Response.json({ tracks: [{ trackId: '123456789012345', title: 'Track', artistNames: ['Artist'], album: { title: 'Album' }, duration: 180 }] });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config), rows = await provider.search('Track Artist', 'LOSSLESS', 'auto');
    assert.equal(rows.length, 4);
    assert.deepEqual(rows.map(row => JSON.parse(row.upstreamId).sourceId.split(':')[0]).sort(), ['arcod', 'monochrome', 'netease', 'qobuzmirror']);
    assert.ok(rows.every(row => row.title === 'Track'));
  } finally { globalThis.fetch = originalFetch; }
});

test('playback skips rate-limited Arcod and falls back to Monochrome', async () => {
  const originalFetch = globalThis.fetch; let arcodStreamCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'arcod.xyz' && url.pathname === '/api/search') return Response.json({ success: true, data: { tracks: { items: [{ id: 101, title: 'Track', performer: { name: 'Artist' }, album: { title: 'Album' }, duration: 180 }] } } });
    if (url.hostname === 'arcod.xyz' && url.pathname.includes('/api/player/stream/')) { arcodStreamCalls += 1; return Response.json({ url: 'https://api.arcod.xyz/blocked.mp3' }); }
    if (url.hostname === 'api.arcod.xyz') return Response.json({ error: 'rate limited' }, { status: 429 });
    if (url.hostname === 'meting.test') return Response.json([]);
    if (url.hostname === 'qobuz.test') return Response.json({ error: 'unavailable' }, { status: 503 });
    if (url.hostname === 'tracks.monochrome.st' && url.pathname === '/search') return Response.json({ tracks: [{ trackId: '123456789012345', title: 'Track', artistNames: ['Artist'], album: { title: 'Album' }, duration: 180 }] });
    if (url.hostname === 'tracks.monochrome.st' && url.pathname === '/track/123456789012345') {
      const response = new Response(new Uint8Array([0x66, 0x4c]), { status: 206, headers: { 'content-type': 'audio/flac', 'content-range': 'bytes 0-1/1000' } });
      Object.defineProperty(response, 'url', { value: url.toString() }); return response;
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config), [row] = await provider.search('Track Artist', 'LOSSLESS', 'auto'), stream = await provider.getStream(row.upstreamId, 'LOSSLESS', 'auto');
    assert.equal(stream?.url, 'https://tracks.monochrome.st/track/123456789012345');
    assert.equal(stream?.encrypted, false); assert.equal(arcodStreamCalls, 1);
  } finally { globalThis.fetch = originalFetch; }
});
