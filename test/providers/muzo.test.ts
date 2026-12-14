import test from 'node:test';
import assert from 'node:assert/strict';
import { MuzoProvider } from '../../src/providers/muzo.js';

const FLAC = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00]);

test('Muzo stream probe forwards Range and re-authenticates a CDN redirect', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Headers }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url: url.toString(), headers });
    if (url.hostname === 'data.kouzu.in') {
      assert.equal(url.pathname, '/api/v1/stream/play');
      assert.equal(headers.get('X-API-Key'), 'test-key');
      assert.equal(headers.get('Range'), 'bytes=0-3');
      return new Response(null, { status: 302, headers: { Location: 'https://cdn.example.test/audio.flac' } });
    }
    assert.equal(url.hostname, 'cdn.example.test');
    assert.equal(headers.get('Authorization'), 'Bearer test-key');
    assert.equal(headers.get('Range'), 'bytes=0-3');
    return new Response(FLAC, { status: 206, headers: {
      'Content-Type': 'audio/flac', 'Content-Range': 'bytes 0-5/6', 'Accept-Ranges': 'bytes',
    } });
  }) as typeof fetch;

  try {
    const provider = new MuzoProvider('test-key');
    const stream = await provider.getStream('muzo:abcdefghijk', 'LOSSLESS', 'auto');
    assert.equal(stream?.format, 'flac');
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Muzo audio proxy forwards client Range through a CDN redirect', async () => {
  const originalFetch = globalThis.fetch;
  const calls: Array<{ url: string; headers: Headers }> = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = new Headers(init?.headers);
    calls.push({ url: url.toString(), headers });
    if (url.hostname === 'data.kouzu.in') {
      assert.equal(headers.get('X-API-Key'), 'test-key');
      return new Response(null, { status: 307, headers: { Location: 'https://cdn.example.test/audio.flac' } });
    }
    assert.equal(headers.get('Authorization'), 'Bearer test-key');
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
    assert.equal(response.headers.get('Content-Range'), 'bytes 0-5/6');
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), FLAC);
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('Muzo proxy rejects insecure redirect targets', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(null, {
    status: 302, headers: { Location: 'http://127.0.0.1/private' },
  })) as typeof fetch;
  try {
    const provider = new MuzoProvider('test-key');
    await assert.rejects(() => provider.fetchAudio('muzo:abcdefghijk',
      new Request('https://worker.example/audio')), /MUZO_STREAM_REDIRECT_UNSAFE/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
