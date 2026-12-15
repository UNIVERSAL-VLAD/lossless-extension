import test from 'node:test';
import assert from 'node:assert/strict';
import { MuzoProvider } from '../../src/providers/muzo.js';

const FLAC = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00]);

test('Muzo resolves the documented lossless endpoint and verifies the CDN FLAC signature', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Headers }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url: url.toString(), headers });
    if (url.hostname === 'data.kouzu.in') {
      assert.equal(url.pathname, '/api/v1/stream/lossless');
      assert.equal(url.searchParams.get('id'), 'abcdefghijk');
      assert.equal(headers.get('X-API-Key'), 'test-key');
      return Response.json({ id: 'abcdefghijk', format: 'flac',
        url: 'https://cdn.example.test/audio.flac', urls: [] });
    }
    assert.equal(url.hostname, 'cdn.example.test');
    assert.equal(headers.get('Authorization'), 'Bearer test-key');
    assert.equal(headers.get('Range'), 'bytes=0-3');
    return new Response(FLAC, { status: 206, headers: {
      'Content-Type': 'audio/flac', 'Content-Range': 'bytes 0-3/6', 'Accept-Ranges': 'bytes',
    } });
  }) as typeof fetch;

  try {
    const provider = new MuzoProvider('test-key');
    const stream = await provider.getStream('muzo:abcdefghijk', 'LOSSLESS', 'auto');
    assert.equal(stream?.format, 'flac');
    assert.equal(stream?.url, 'https://cdn.example.test/audio.flac');
    assert.equal(calls.length, 2);
  } finally { globalThis.fetch = originalFetch; }
});

test('Muzo audio proxy sends authenticated Range requests to the validated FLAC CDN', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Headers }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url: url.toString(), headers });
    if (url.pathname === '/api/v1/stream/lossless') {
      return Response.json({ format: 'flac', url: 'https://cdn.example.test/audio.flac' });
    }
    assert.equal(headers.get('Authorization'), 'Bearer test-key');
    if (headers.get('Range') === 'bytes=0-3') {
      return new Response(FLAC, { status: 206, headers: { 'Content-Type': 'audio/flac' } });
    }
    assert.equal(headers.get('Range'), 'bytes=0-5');
    return new Response(FLAC, { status: 206, headers: {
      'Content-Type': 'audio/flac', 'Content-Range': 'bytes 0-5/6', 'Accept-Ranges': 'bytes',
    } });
  }) as typeof fetch;

  try {
    const provider = new MuzoProvider('test-key');
    const response = await provider.fetchAudio('muzo:abcdefghijk',
      new Request('https://worker.example/audio', { headers: { Range: 'bytes=0-5' } }));
    assert.equal(response.status, 206);
    assert.equal(response.headers.get('Content-Type'), 'audio/flac');
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-5/6');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), FLAC);
    assert.equal(calls.length, 3);
  } finally { globalThis.fetch = originalFetch; }
});

test('Muzo refuses a CDN rendition that is Opus instead of FLAC', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/v1/stream/lossless')
      return Response.json({ format: 'flac', url: 'https://cdn.example.test/audio.opus' });
    return new Response(new Uint8Array([0x4f, 0x67, 0x67, 0x53]), {
      status: 206, headers: { 'Content-Type': 'audio/ogg' },
    });
  }) as typeof fetch;
  try {
    const provider = new MuzoProvider('test-key');
    const stream = await provider.getStream('muzo:abcdefghijk', 'LOSSLESS', 'auto');
    assert.equal(stream, null);
  } finally { globalThis.fetch = originalFetch; }
});

test('Muzo tries the next documented CDN mirror when the first is not FLAC', async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/v1/stream/lossless')
      return Response.json({ format: 'flac', urls: [
        'https://bad.example.test/audio', 'https://good.example.test/audio',
      ] });
    requested.push(url.hostname);
    return new Response(url.hostname === 'good.example.test' ? FLAC :
      new Uint8Array([0x4f, 0x67, 0x67, 0x53]), { status: 206 });
  }) as typeof fetch;
  try {
    const provider = new MuzoProvider('test-key');
    const stream = await provider.getStream('muzo:abcdefghijk', 'LOSSLESS', 'auto');
    assert.equal(stream?.url, 'https://good.example.test/audio');
    assert.deepEqual(requested, ['bad.example.test', 'good.example.test']);
  } finally { globalThis.fetch = originalFetch; }
});

test('Muzo rejects insecure CDN URLs', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    format: 'flac', url: 'http://127.0.0.1/private',
  })) as typeof fetch;
  try {
    const provider = new MuzoProvider('test-key');
    assert.equal(await provider.getStream('muzo:abcdefghijk', 'LOSSLESS', 'auto'), null);
  } finally { globalThis.fetch = originalFetch; }
});

test('Muzo search drops video rows even when the API labels them as songs', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({
    topResult: { type: 'song', videoId: 'abcdefghijk', title: 'Black and Yellow', subtitle: 'Video' },
    sections: [{ items: [
      { type: 'song', videoId: 'lmnopqrstuv', title: 'Black and Yellow', subtitle: 'Video • 3:37' },
      { type: 'song', videoId: 'zyxwvutsrqp', title: 'Black and Yellow', artists: [{ name: 'Wiz Khalifa' }] },
    ] }],
  }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as typeof fetch;
  try {
    const provider = new MuzoProvider('test-key');
    const tracks = await provider.search('Black and Yellow', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].title, 'Black and Yellow');
    assert.equal(tracks[0].artist, 'Wiz Khalifa');
  } finally { globalThis.fetch = originalFetch; }
});
