import test from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../../src/config.js';
import { normalizeTrackText } from '../../src/normalize.js';
import { PrimaryFallbackProvider } from '../../src/providers/primary-fallback.js';
import type { QobuzTrack } from '../../src/types.js';

test('track matching preserves letters and numbers from non-Latin scripts', () => {
  assert.equal(normalizeTrackText('オーバーライド'), 'オーバーライド');
  assert.equal(normalizeTrackText('バガパ'), 'バガパ');
  assert.equal(normalizeTrackText('Привіт, світе!'), 'привітсвіте');
  assert.equal(normalizeTrackText('你好，世界！'), '你好世界');
  assert.equal(normalizeTrackText('مرحبا بالعالم'), 'مرحبابالعالم');
});

test('track matching remains case-insensitive and ignores separators and Latin diacritics', () => {
  assert.equal(normalizeTrackText('Beyoncé — Déjà Vu'), 'beyoncedejavu');
  assert.equal(normalizeTrackText('HELLO_world 2026'), 'helloworld2026');
});

const TEST_ENV = { MUZO_API_KEY: 'test-muzo-key' };

function decodePayload(track: { upstreamId: string }) {
  return JSON.parse(Buffer.from(track.upstreamId.slice(9), 'base64url').toString('utf8'));
}

function installAggregatedSearchMocks(options: { failMuzo?: boolean } = {}) {
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === 'data.kouzu.in') {
      assert.equal(url.pathname, '/api/v1/ytm/search');
      assert.equal(url.searchParams.get('q'), 'Dancin Vibes Roma');
      if (options.failMuzo) return new Response('upstream unavailable', { status: 503 });
      assert.equal(new Headers(init?.headers).get('X-API-Key'), 'test-muzo-key');
      return Response.json({ sections: [{ items: [{
        type: 'song', videoId: 'abcdefghijk', title: 'Dancin Vibes',
        subtitle: 'Song • Roma', durationSeconds: 210,
      }] }] });
    }
    if (url.hostname === 'search.kuwo.cn') {
      assert.equal(url.pathname, '/r.s');
      return Response.json({ abslist: [{
        DC_TARGETID: 'kuwo-1', MUSICRID: 'MUSIC_kuwo-1',
        SONGNAME: 'Dancin Vibes', ARTIST: 'Roma', ALBUM: 'Test',
        DURATION: '210', FORMATS: 'ALFLAC',
      }] });
    }
    if (url.hostname === 'mobiles.kugou.com') {
      assert.equal(url.pathname, '/api/v3/search/song');
      return Response.json({ status: 1, data: { info: [{
        hash: 'aa11bb22cc33dd44ee55ff6677889900',
        sqhash: '11223344556677889900aabbccddeeff',
        songname: 'Dancin Vibes', singername: 'Roma', album_name: 'Test',
        duration: 210, sqfilesize: 25000000,
      }] } });
    }
    if (url.hostname === 'music.163.com') {
      assert.equal(url.pathname, '/api/search/get');
      const form = new URLSearchParams(String(init?.body ?? ''));
      assert.equal(form.get('s'), 'Dancin Vibes Roma');
      return Response.json({ result: { songs: [{
        id: 123456, name: 'Dancin Vibes', artists: [{ name: 'Roma' }],
        album: { name: 'Test' }, dt: 210000,
      }] } });
    }
    assert.equal(url.hostname, 'music-api.gdstudio.xyz');
    assert.equal(url.searchParams.get('types'), 'search');
    assert.equal(url.searchParams.get('source'), 'joox');
    return Response.json([{ id: 'joox-1', name: 'Dancin Vibes', artist: 'Roma', play_duration: 210 }]);
  }) as typeof fetch;
  return { hosts, restore: () => { globalThis.fetch = originalFetch; } };
}

test('root search aggregates matching results from every enabled provider', async () => {
  const mock = installAggregatedSearchMocks();
  try {
    const provider = new PrimaryFallbackProvider(loadConfig(TEST_ENV));
    const tracks = await provider.search('Dancin Vibes Roma', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 5);
    assert.deepEqual(tracks.map(track => decodePayload(track).source), [
      'muzo', 'kuwo', 'kugou', 'netease', 'joox',
    ]);
    assert.ok(tracks.every(track => track.title === 'Dancin Vibes'));
    assert.equal(tracks[0].artist, 'Roma', 'Muzo subtitle must not leak the Song type into artist metadata');
    assert.ok(tracks.every(track => decodePayload(track).id.length > 0));
    assert.deepEqual(new Set(mock.hosts), new Set([
      'data.kouzu.in', 'search.kuwo.cn', 'mobiles.kugou.com',
      'music.163.com', 'music-api.gdstudio.xyz',
    ]));
  } finally {
    mock.restore();
  }
});

test('root search keeps results from the other providers when one catalog fails', async () => {
  const mock = installAggregatedSearchMocks({ failMuzo: true });
  try {
    const provider = new PrimaryFallbackProvider(loadConfig(TEST_ENV));
    const tracks = await provider.search('Dancin Vibes Roma', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 4);
    assert.deepEqual(tracks.map(track => decodePayload(track).source), [
      'kuwo', 'kugou', 'netease', 'joox',
    ]);
    assert.equal(mock.hosts.length, 5);
  } finally {
    mock.restore();
  }
});

/** Links two catalog rows and tells whether the first may fall back to the second. */
function areLinked(first: Omit<QobuzTrack, 'upstreamId'>, second: Omit<QobuzTrack, 'upstreamId'>): boolean {
  const provider = new PrimaryFallbackProvider(loadConfig(TEST_ENV));
  const row = (source: string, id: string, track: Omit<QobuzTrack, 'upstreamId'>): QobuzTrack => ({
    ...track, upstreamId: 'primary1_' + Buffer.from(JSON.stringify({ source, id, title: track.title })).toString('base64url'),
  });
  const [linked] = provider.linkFallbacks([row('muzo', 'muzo:abcdefghijk', first), row('netease', '123456', second)]);
  return provider.hasFallback(linked!.upstreamId);
}

test('C418 is linked to Daniel Rosenfeld but not to unrelated artists', () => {
  const wanted = { title: 'Aria Math', artist: 'C418', duration: 234 };
  assert.equal(areLinked(wanted, { title: 'Aria Math', artist: 'Daniel Rosenfeld', duration: 235 }), true);
  assert.equal(areLinked(wanted, { title: 'Aria Math', artist: 'Daniel Rosenfeld Orchestra', duration: 234 }), false);
});

test('a shared ISRC decides over titles, and another artist or duration is never linked', () => {
  const wanted = { title: 'オーバーライド', artist: '吉田夜世', duration: 139 };
  assert.equal(areLinked({ ...wanted, isrc: 'TC-JPY-23-33425' }, { title: 'Override', artist: '吉田夜世', duration: 139, isrc: 'TCJPY2333425' }), true);
  assert.equal(areLinked(wanted, { ...wanted, artist: 'Mafumafu', duration: 140 }), false);
  assert.equal(areLinked(wanted, { ...wanted, duration: 180 }), false);
});
