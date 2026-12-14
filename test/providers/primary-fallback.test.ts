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

function muzoPayload(items: Array<Record<string, unknown>>) {
  return { sections: [{ items }] };
}

function song(id: string, title: string, artist: string) {
  return { type: 'song', videoId: id, title, artists: [{ name: artist }], durationSeconds: 210 };
}

const TEST_ENV = { MUZO_API_KEY: 'test-muzo-key' };

test('root search uses Muzo first and does not query disabled providers when it has results', async () => {
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    assert.equal(url.hostname, 'data.kouzu.in');
    assert.equal(url.pathname, '/api/v1/ytm/search');
    assert.equal(url.searchParams.get('q'), 'Self Aware');
    assert.equal(new Headers(init?.headers).get('X-API-Key'), 'test-muzo-key');
    return Response.json(muzoPayload([song('abcdefghijk', 'Self Aware', 'Rivers Cuomo')]));
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig(TEST_ENV));
    const tracks = await provider.search('Self Aware', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, 'Self Aware');
    assert.equal(tracks[0]?.format, 'flac');
    const payload = JSON.parse(Buffer.from(tracks[0]!.upstreamId.slice(9), 'base64url').toString('utf8'));
    assert.equal(payload.source, 'muzo');
    assert.deepEqual(hosts, ['data.kouzu.in']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('root search falls back to Kuwo after Muzo has no results', async () => {
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === 'data.kouzu.in') return Response.json(muzoPayload([]));
    assert.equal(url.hostname, 'search.kuwo.cn');
    assert.equal(url.pathname, '/r.s');
    assert.equal(url.searchParams.get('all'), 'Numb Linkin Park');
    return Response.json({ abslist: [{
      DC_TARGETID: 'kw-12345', MUSICRID: 'MUSIC_99999',
      SONGNAME: 'Numb', ARTIST: 'Linkin Park', ALBUM: 'Meteora',
      DURATION: '185', FORMATS: 'ALFLAC',
    }] });
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig(TEST_ENV));
    const tracks = await provider.search('Numb Linkin Park', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, 'Numb');
    const payload = JSON.parse(Buffer.from(tracks[0]!.upstreamId.slice(9), 'base64url').toString('utf8'));
    assert.equal(payload.source, 'kuwo');
    assert.equal(payload.id, 'kuwo:kw-12345:185');
    assert.deepEqual(hosts, ['data.kouzu.in', 'search.kuwo.cn']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test('root search falls back to Kugou after Muzo and Kuwo have no results', async () => {
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === 'data.kouzu.in') return Response.json(muzoPayload([]));
    if (url.hostname === 'search.kuwo.cn') return Response.json({ abslist: [] });
    assert.equal(url.hostname, 'mobiles.kugou.com');
    assert.equal(url.pathname, '/api/v3/search/song');
    return Response.json({ status: 1, data: { info: [{
      hash: 'aa11bb22cc33dd44ee55ff6677889900',
      sqhash: '11223344556677889900aabbccddeeff',
      songname: 'Numb', singername: 'Linkin Park', album_name: 'Meteora',
      duration: 185, sqfilesize: 25000000,
    }] } });
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig(TEST_ENV));
    const tracks = await provider.search('Numb Linkin Park', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, 'Numb');
    const payload = JSON.parse(Buffer.from(tracks[0]!.upstreamId.slice(9), 'base64url').toString('utf8'));
    assert.equal(payload.source, 'kugou');
    assert.equal(payload.id, 'kugou:aa11bb22cc33dd44ee55ff6677889900:11223344556677889900aabbccddeeff:185::');
    assert.deepEqual(hosts, ['data.kouzu.in', 'search.kuwo.cn', 'mobiles.kugou.com']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('root search falls back to NetEase when Muzo, Kuwo, and Kugou have no results', async () => {
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === 'data.kouzu.in') return Response.json(muzoPayload([]));
    if (url.hostname === 'search.kuwo.cn') return Response.json({ abslist: [] });
    assert.equal(url.hostname, 'music.163.com');
    assert.equal(url.pathname, '/api/search/get');
    assert.equal(init?.method, 'POST');
    const form = new URLSearchParams(String(init?.body ?? ''));
    assert.equal(form.get('s'), 'Numb Linkin Park');
    return Response.json({ result: { songs: [{
      id: 123456, name: 'Numb', artists: [{ name: 'Linkin Park' }],
      album: { name: 'Meteora' }, dt: 185000,
    }] } });
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig(TEST_ENV));
    const tracks = await provider.search('Numb Linkin Park', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    const payload = JSON.parse(Buffer.from(tracks[0]!.upstreamId.slice(9), 'base64url').toString('utf8'));
    assert.equal(payload.source, 'netease');
    assert.deepEqual(hosts, ['data.kouzu.in', 'search.kuwo.cn', 'mobiles.kugou.com', 'music.163.com']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('root search uses JOOX fifth after Kuwo, Kugou, and NetEase', async () => {
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === 'data.kouzu.in') return Response.json(muzoPayload([]));
    if (url.hostname === 'search.kuwo.cn') return Response.json({ abslist: [] });
    if (url.hostname === 'mobiles.kugou.com') return Response.json({ status: 1, data: { info: [] } });
    if (url.hostname === 'music.163.com') return Response.json({ result: { songs: [] } });
    assert.equal(url.hostname, 'music-api.gdstudio.xyz');
    assert.equal(url.searchParams.get('types'), 'search');
    assert.equal(url.searchParams.get('source'), 'joox');
    return Response.json([{ id: 'joox-123', name: 'Fallback track', artist: 'Test Artist' }]);
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig(TEST_ENV));
    const tracks = await provider.search('Fallback track', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, 'Fallback track');
    const payload = JSON.parse(Buffer.from(tracks[0]!.upstreamId.slice(9), 'base64url').toString('utf8'));
    assert.equal(payload.source, 'joox');
    assert.deepEqual(hosts, ['data.kouzu.in', 'search.kuwo.cn', 'mobiles.kugou.com', 'music.163.com', 'music-api.gdstudio.xyz']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
