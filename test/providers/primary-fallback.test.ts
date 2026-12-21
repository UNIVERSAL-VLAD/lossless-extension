import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTrackText, selectMonochromeMatch, type TrackPayload } from '../../src/providers/primary-fallback.js';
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

test('translated title is matched using the same artist and near-identical duration', () => {
  const wanted: TrackPayload = {
    source: 'netease',
    id: '123456',
    title: 'オーバーライド',
    artist: '吉田夜世',
    duration: 139,
  };
  const correct: QobuzTrack = {
    upstreamId: '175195196429139968',
    title: 'Override',
    artist: '吉田夜世',
    duration: 139,
  };
  const unrelated: QobuzTrack = {
    upstreamId: '268300405736308736',
    title: 'オーバーライド',
    artist: 'Mafumafu',
    duration: 140,
  };

  assert.equal(selectMonochromeMatch(wanted, [unrelated, correct])?.upstreamId, correct.upstreamId);
});

test('translated title is not accepted when the artist or duration does not match', () => {
  const wanted: TrackPayload = {
    source: 'netease',
    id: '123456',
    title: 'オーバーライド',
    artist: '吉田夜世',
    duration: 139,
  };
  const wrongArtist: QobuzTrack = {
    upstreamId: 'wrong-artist',
    title: 'Override',
    artist: 'Mafumafu',
    duration: 139,
  };
  const wrongDuration: QobuzTrack = {
    upstreamId: 'wrong-duration',
    title: 'Override',
    artist: '吉田夜世',
    duration: 180,
  };

  assert.equal(selectMonochromeMatch(wanted, [wrongArtist, wrongDuration]), null);
});

test('matching ISRC takes priority over translated titles', () => {
  const wanted: TrackPayload = {
    source: 'netease',
    id: '123456',
    title: 'オーバーライド',
    artist: '吉田夜世',
    duration: 139,
    isrc: 'TC-JPY-23-33425',
  };
  const correct: QobuzTrack = {
    upstreamId: 'correct-isrc',
    title: 'Override',
    artist: '吉田夜世',
    duration: 139,
    isrc: 'TCJPY2333425',
  };

  assert.equal(selectMonochromeMatch(wanted, [correct])?.upstreamId, 'correct-isrc');
});


import { loadConfig } from '../../src/config.js';
import { PrimaryFallbackProvider } from '../../src/providers/primary-fallback.js';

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

test('C418 and Daniel Rosenfeld are recognized as the same artist for stream matching', () => {
  const wanted: TrackPayload = {
    source: 'muzo',
    id: 'muzo:aria-math',
    title: 'Aria Math',
    artist: 'C418',
    duration: 234,
  };
  const correct: QobuzTrack = {
    upstreamId: 'netease:aria-math',
    title: 'Aria Math',
    artist: 'Daniel Rosenfeld',
    duration: 235,
  };

  assert.equal(selectMonochromeMatch(wanted, [correct])?.upstreamId, correct.upstreamId);
});

test('artist aliases do not match unrelated artists', () => {
  const wanted: TrackPayload = {
    source: 'muzo',
    id: 'muzo:aria-math',
    title: 'Aria Math',
    artist: 'C418',
    duration: 234,
  };
  const unrelated: QobuzTrack = {
    upstreamId: 'wrong-artist',
    title: 'Aria Math',
    artist: 'Daniel Rosenfeld Orchestra',
    duration: 234,
  };

  assert.equal(selectMonochromeMatch(wanted, [unrelated]), null);
});
