import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicFallbackProvider } from '../../src/providers/public-fallback.js';
import type { Config } from '../../src/config.js';

const config = {
  requestTimeoutMs: 1000,
  qobuzMirrorBaseUrl: 'https://qobuz.test/a',
  neteaseBaseUrl: 'https://meting.test/meting/',
} as Config;

test('search aggregates Arcod, Netease and Qobuz mirror results', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'arcod.xyz') return Response.json({ success: true, data: { tracks: { items: [{ id: 101, title: 'Track', performer: { name: 'Artist' }, album: { title: 'Album' }, duration: 180 }] } } });
    if (url.hostname === 'meting.test') return Response.json([{ name: 'Track', artist: ['Artist'], album: 'Album', url: 'https://meting.test/url?id=202' }]);
    if (url.hostname === 'qobuz.test') return Response.json({ tracks: [{ id: '303', title: 'Track', artist: 'Artist', album: 'Album', duration: 180 }] });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config);
    const rows = await provider.search('Track Artist', 'LOSSLESS', 'auto');
    assert.equal(rows.length, 3);
    assert.deepEqual(rows.map(row => JSON.parse(row.upstreamId).sourceId.split(':')[0]).sort(), ['arcod', 'netease', 'qobuzmirror']);
    assert.ok(rows.every(row => row.title === 'Track'));
  } finally { globalThis.fetch = originalFetch; }
});

test('playback skips a rate-limited source and falls back without retrying it', async () => {
  const originalFetch = globalThis.fetch;
  let arcodStreamCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'arcod.xyz' && url.pathname === '/api/search') return Response.json({ success: true, data: { tracks: { items: [{ id: 101, title: 'Track', performer: { name: 'Artist' }, album: { title: 'Album' }, duration: 180 }] } } });
    if (url.hostname === 'arcod.xyz' && url.pathname.includes('/api/player/stream/')) {
      arcodStreamCalls += 1;
      return Response.json({ url: 'https://api.arcod.xyz/blocked.mp3' });
    }
    if (url.hostname === 'api.arcod.xyz') return Response.json({ error: 'rate limited' }, { status: 429 });
    if (url.hostname === 'meting.test' && url.searchParams.get('type') === 'search') return Response.json([{ name: 'Track', artist: ['Artist'], album: 'Album', url: 'https://meting.test/url?id=202' }]);
    if (url.hostname === 'meting.test' && url.searchParams.get('type') === 'url') return new Response(null, { status: 302, headers: { location: 'https://cdn.example/track.flac' } });
    if (url.hostname === 'cdn.example') { const response = new Response(new Uint8Array([0x66, 0x4c]), { status: 206, headers: { 'content-type': 'audio/flac', 'content-range': 'bytes 0-1/1000' } }); Object.defineProperty(response, 'url', { value: 'https://cdn.example/track.flac' }); return response; }
    if (url.hostname === 'qobuz.test') return Response.json({ tracks: [] });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config);
    const [row] = await provider.search('Track Artist', 'LOSSLESS', 'auto');
    const stream = await provider.getStream(row.upstreamId, 'LOSSLESS', 'auto');
    assert.equal(stream?.url, 'https://cdn.example/track.flac');
    assert.equal(stream?.encrypted, false);
    assert.equal(arcodStreamCalls, 1, 'the failed Arcod source must not be retried during fallback');
  } finally { globalThis.fetch = originalFetch; }
});
