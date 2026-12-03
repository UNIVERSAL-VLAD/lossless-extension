import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config.js';
import { createProvider } from '../../src/providers/index.js';
import { MonochromeProvider } from '../../src/providers/monochrome.js';

test('the normal addon defaults to Monochrome', () => {
  const config = loadConfig({});
  assert.equal(config.provider, 'monochrome');
  assert.ok(createProvider(config) instanceof MonochromeProvider);
});

test('legacy provider environment values cannot change the normal Monochrome provider', () => {
  const config = loadConfig({ QOBUZ_PROVIDER: 'multi' });
  assert.ok(createProvider(config) instanceof MonochromeProvider);
});

test('Monochrome search maps tracks and stream resolves to its track endpoint', async () => {
  const originalFetch = globalThis.fetch;
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    requested.push(url.toString());
    assert.equal(url.hostname, 'tracks.monochrome.st');
    if (url.pathname === '/search/tracks') {
      assert.equal(url.searchParams.get('q'), 'Daft Punk');
      return Response.json({ tracks: [{
        id: 12345,
        title: 'Get Lucky',
        artistNames: ['Daft Punk', 'Pharrell Williams'],
        duration: 369000,
        artwork: 'https://images.example/cover.jpg',
      }] });
    }
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new MonochromeProvider(loadConfig({}));
    const tracks = await provider.search('Daft Punk', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.upstreamId, '12345');
    assert.equal(tracks[0]?.title, 'Get Lucky');
    assert.equal(tracks[0]?.artist, 'Daft Punk, Pharrell Williams');
    assert.equal(tracks[0]?.duration, 369);
    assert.equal(tracks[0]?.format, 'flac');

    const stream = await provider.getStream('12345', 'LOSSLESS', 'auto');
    assert.equal(stream?.url, 'https://tracks.monochrome.st/track/12345');
    assert.equal(stream?.format, 'flac');
    assert.equal(requested.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
