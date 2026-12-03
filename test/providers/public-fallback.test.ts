import test from 'node:test';
import assert from 'node:assert/strict';
import { PublicFallbackProvider } from '../../src/providers/public-fallback.js';
import type { Config } from '../../src/config.js';

const config = {
  requestTimeoutMs: 1000, upstreamRetries: 0,
  apiBaseUrl: 'https://qobuz-dll.test',
  instableBaseUrl: 'https://instable.test',
  qobuzMirrorBaseUrl: 'https://qobuz.test/a',
} as Config;

function flacResponse(url: string, signature = [0x66, 0x4c, 0x61, 0x43]): Response {
  const response = new Response(new Uint8Array(signature), { status: 206, headers: { 'content-type': 'audio/flac', 'content-range': 'bytes 0-3/1000' } });
  Object.defineProperty(response, 'url', { value: url });
  return response;
}

test('search returns only providers that advertise lossless FLAC', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'qobuz-dll.test' && url.pathname === '/api/get-music') return Response.json({ success: true, data: { tracks: { items: [
      { id: 11, title: 'FLAC Qobuz', maximum_bit_depth: 24, performer: { name: 'Artist' } },
      { id: 12, title: 'MP3 Qobuz', maximum_bit_depth: 0, performer: { name: 'Artist' } },
    ] } } });
    if (url.hostname === 'instable.test' && url.pathname === '/api/search') return Response.json({ success: true, data: { tracks: { items: [
      { id: 21, title: 'FLAC Instable', maximum_bit_depth: 16, performer: { name: 'Artist' } },
    ] } } });
    if (url.hostname === 'arcod.xyz' && url.pathname === '/api/search') return Response.json({ success: true, data: { tracks: { items: [
      { id: 31, title: 'FLAC Arcod', maximum_bit_depth: 24, performer: { name: 'Artist' } },
      { id: 32, title: 'Unknown Arcod', performer: { name: 'Artist' } },
    ] } } });
    if (url.hostname === 'qobuz.test' && url.pathname === '/a/search') return Response.json({ tracks: [
      { id: 41, title: 'FLAC Mirror', artist: 'Artist', format: 'flac' },
      { id: 42, title: 'MP3 Mirror', artist: 'Artist', format: 'mp3' },
    ] });
    if (url.hostname === 'archive.org' && url.pathname === '/advancedsearch.php') return Response.json({ response: { docs: [] } });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config);
    const rows = await provider.search('Artist', 'LOSSLESS', 'auto');
    const names = rows.map(row => row.title).sort();
    assert.deepEqual(names, ['FLAC Arcod', 'FLAC Instable', 'FLAC Mirror', 'FLAC Qobuz']);
    assert.ok(rows.every(row => row.format === 'flac'));
    assert.ok(rows.every(row => !row.upstreamId.includes('monochrome') && !row.upstreamId.includes('netease')));
  } finally { globalThis.fetch = originalFetch; }
});

test('stream is returned only after the FLAC file signature is verified', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'qobuz-dll.test' && url.pathname === '/api/download-music') return Response.json({ success: true, data: { url: 'https://cdn.test/track.flac' } });
    if (url.hostname === 'cdn.test') return flacResponse(url.toString());
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config);
    const stream = await provider.getStream(JSON.stringify({ sourceId: 'qobuzdl:11', title: 'Track', artist: 'Artist' }), 'LOSSLESS', 'auto');
    assert.equal(stream?.url, 'https://cdn.test/track.flac');
    assert.equal(stream?.format, 'flac');
  } finally { globalThis.fetch = originalFetch; }
});

test('rejects a non-FLAC payload even when the URL ends in .flac', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'qobuz-dll.test' && url.pathname === '/api/download-music') return Response.json({ success: true, data: { url: 'https://cdn.test/fake.flac' } });
    if (url.hostname === 'cdn.test') return flacResponse(url.toString(), [0x49, 0x44, 0x33, 0x04]);
    if (url.hostname === 'qobuz-dll.test' && url.pathname === '/api/get-music') return Response.json({ success: true, data: { tracks: { items: [] } } });
    if (url.hostname === 'instable.test' && url.pathname === '/api/search') return Response.json({ success: true, data: { tracks: { items: [] } } });
    if (url.hostname === 'arcod.xyz' && url.pathname === '/api/search') return Response.json({ success: true, data: { tracks: { items: [] } } });
    if (url.hostname === 'qobuz.test' && url.pathname === '/a/search') return Response.json({ tracks: [] });
    if (url.hostname === 'archive.org' && url.pathname === '/advancedsearch.php') return Response.json({ response: { docs: [] } });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config);
    await assert.rejects(
      provider.getStream(JSON.stringify({ sourceId: 'qobuzdl:11', title: 'Track', artist: 'Artist' }), 'LOSSLESS', 'auto'),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'FLAC_STREAM_UNAVAILABLE');
        assert.ok(Array.isArray((error as { details?: { attempts?: unknown[] } }).details?.attempts));
        return true;
      },
    );
  } finally { globalThis.fetch = originalFetch; }
});

test('Arcod retries numeric Qobuz quality IDs and accepts only verified FLAC', async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'arcod.xyz' && url.pathname === '/api/player/stream/31') {
      const quality = url.searchParams.get('quality') ?? '';
      requested.push(quality);
      if (quality === '27') return Response.json({ error: 'tier unavailable' }, { status: 400 });
      if (quality === '7') return Response.json({ url: 'https://cdn.test/arcod.flac', format: 'flac' });
      return Response.json({ error: 'unexpected quality' }, { status: 400 });
    }
    if (url.hostname === 'cdn.test') return flacResponse(url.toString());
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config);
    const stream = await provider.getStream(JSON.stringify({
      sourceId: 'arcod:31', title: 'Track', artist: 'Artist', duration: 180,
    }), 'LOSSLESS', 'auto');
    assert.deepEqual(requested, ['27', '7']);
    assert.equal(stream?.url, 'https://cdn.test/arcod.flac');
    assert.equal(stream?.format, 'flac');
  } finally { globalThis.fetch = originalFetch; }
});

test('Audius uses only downloadable original FLAC uploads and verifies the downloaded bytes', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.hostname === 'discoveryprovider.audius.co' && url.pathname === '/v1/tracks/abc123/download') {
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: 'https://cdn.test/original.flac' } });
    }
    if (url.hostname === 'cdn.test') return flacResponse(url.toString());
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config);
    const stream = await provider.getStream(JSON.stringify({
      sourceId: 'audius:abc123', title: 'Track', artist: 'Artist', duration: 180,
    }), 'LOSSLESS', 'auto');
    assert.equal(stream?.url, 'https://cdn.test/original.flac');
    assert.equal(stream?.format, 'flac');
  } finally { globalThis.fetch = originalFetch; }
});

test('Audius search lists only tracks with a downloadable original FLAC file', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'qobuz-dll.test') return Response.json({ success: true, data: { tracks: { items: [] } } });
    if (url.hostname === 'instable.test') return Response.json({ success: true, data: { tracks: { items: [] } } });
    if (url.hostname === 'arcod.xyz') return Response.json({ success: true, data: { tracks: { items: [] } } });
    if (url.hostname === 'qobuz.test') return Response.json({ tracks: [] });
    if (url.hostname === 'discoveryprovider.audius.co') return Response.json({ data: [
      { id: 'flac123', title: 'Original FLAC', duration: 180, orig_filename: 'original.flac', is_original_available: true, is_downloadable: true, user: { name: 'Artist' } },
      { id: 'wav123', title: 'Original WAV', duration: 180, orig_filename: 'original.wav', is_original_available: true, is_downloadable: true, user: { name: 'Artist' } },
      { id: 'mp3123', title: 'MP3 Preview', duration: 180, orig_filename: 'preview.mp3', is_original_available: false, is_downloadable: true, user: { name: 'Artist' } },
    ] });
    if (url.hostname === 'archive.org') return Response.json({ response: { docs: [] } });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider(config);
    const rows = await provider.search('Artist Original', 'LOSSLESS', 'auto');
    assert.deepEqual(rows.map(row => row.title), ['Original FLAC']);
    assert.equal(rows[0]?.format, 'flac');
    assert.ok(rows[0]?.upstreamId.includes('audius:flac123'));
  } finally { globalThis.fetch = originalFetch; }
});


test('Jamendo lists and resolves only tracks with permitted FLAC downloads', async () => {
  const originalFetch = globalThis.fetch;
  const requests: URL[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    requests.push(url);
    if (url.hostname === 'api.jamendo.com' && url.pathname === '/v3.0/tracks/') {
      assert.equal(url.searchParams.get('audioformat'), 'flac');
      assert.equal(url.searchParams.get('audiodlformat'), 'flac');
      return Response.json({ results: [
        { id: 501, name: 'Allowed FLAC', artist_name: 'Artist', duration: 180, audiodownload_allowed: true },
        { id: 502, name: 'Preview only', artist_name: 'Artist', duration: 180, audiodownload_allowed: false },
      ] });
    }
    if (url.hostname === 'api.jamendo.com' && url.pathname === '/v3.0/tracks/file/') {
      assert.equal(url.searchParams.get('audioformat'), 'flac');
      assert.equal(url.searchParams.get('audiodlformat'), 'flac');
      assert.equal(url.searchParams.get('id'), '501');
      assert.equal(init?.redirect, 'manual');
      return new Response(null, { status: 302, headers: { location: 'https://cdn.test/jamendo-original.flac' } });
    }
    if (url.hostname === 'cdn.test') return flacResponse(url.toString());
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider({ ...config, jamendoClientId: 'test-client' });
    const rows = await provider.search('Artist Allowed', 'LOSSLESS', 'auto');
    assert.deepEqual(rows.filter(row => row.upstreamId.includes('jamendo:')).map(row => row.title), ['Allowed FLAC']);
    const stream = await provider.getStream(JSON.stringify({
      sourceId: 'jamendo:501', title: 'Allowed FLAC', artist: 'Artist', duration: 180,
    }), 'LOSSLESS', 'auto');
    assert.equal(stream?.url, 'https://cdn.test/jamendo-original.flac');
    assert.equal(stream?.format, 'flac');
  } finally { globalThis.fetch = originalFetch; }
});

test('Jamendo rejects downloads without an HTTPS redirect', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.jamendo.com' && url.pathname === '/v3.0/tracks/file/')
      return new Response(null, { status: 302, headers: { location: 'http://cdn.test/not-secure.flac' } });
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new PublicFallbackProvider({ ...config, jamendoClientId: 'test-client' });
    await assert.rejects(
      provider.getStream(JSON.stringify({ sourceId: 'jamendo:501', title: 'Track', artist: 'Artist' }), 'LOSSLESS', 'auto'),
      (error: unknown) => {
        assert.equal((error as { code?: string }).code, 'FLAC_STREAM_UNAVAILABLE');
        return true;
      },
    );
  } finally { globalThis.fetch = originalFetch; }
});
