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

function arcodPayload(items: Array<Record<string, unknown>>) {
  return { data: { tracks: { items } } };
}

test('primary search aggregates tracks from every active lossless catalog', async () => {
  const originalFetch = globalThis.fetch;
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    calls.push(url.hostname);
    if (url.hostname === 'arcod.xyz') return Response.json(arcodPayload([{
      id: 1068442, title: 'One More Time', performer: { name: 'Daft Punk' },
      album: { title: 'Discovery' }, duration: 320, maximum_bit_depth: 24,
    }]));
    if (url.hostname === 'api.qijieya.cn') return Response.json([{ id: '123456', name: 'Numb', artist: 'Linkin Park', duration: 185 }]);
    if (url.hostname === 'music-api.gdstudio.xyz') {
      if (url.searchParams.get('types') === 'search') return Response.json([{
        id: 'joox-track-123', name: 'Fly Away', artist: ['TheFatRat'], play_duration: 214,
      }]);
      if (url.searchParams.get('types') === 'pic') return Response.json({});
    }
    if (url.hostname === 'tracks.monochrome.st') return Response.json({ tracks: [{ id: 'mono-123', title: 'Fallback track', artistNames: ['Test Artist'], duration: 200000 }] });
    if (url.hostname === 'vocadb.net') return Response.json({ items: [] });
    if (url.hostname === 'discoveryprovider.audius.co') return Response.json({ data: [] });
    if (url.hostname === 'archive.org') return Response.json({ response: { docs: [] } });
    if (url.hostname === 'soundfean-musics.onrender.com') return Response.json({ tracks: [] });
    if (url.hostname === 'qobuz-dll.foreyou.workers.dev' || url.hostname === 'instable.arcod.xyz')
      return Response.json({ tracks: [] });
    throw new Error('Unexpected upstream ' + url.hostname);
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig({}));
    const tracks = await provider.search('music discovery test', 'LOSSLESS', 'auto');
    const titles = tracks.map(track => track.title);
    assert.ok(titles.includes('One More Time'));
    assert.ok(titles.includes('Numb'));
    assert.ok(titles.includes('Fly Away'));
    assert.ok(titles.includes('Fallback track'));
    assert.ok(calls.includes('arcod.xyz'));
    assert.ok(calls.includes('api.qijieya.cn'));
    assert.ok(calls.includes('music-api.gdstudio.xyz'));
    assert.ok(calls.includes('tracks.monochrome.st'));
    assert.ok(calls.includes('qobuz-dll.foreyou.workers.dev'));
    assert.ok(calls.includes('instable.arcod.xyz'));
    assert.ok(calls.includes('soundfean-musics.onrender.com'));
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('VocaDB expands Japanese and romanized Vocaloid names before searching audio catalogs', async () => {
  const originalFetch = globalThis.fetch;
  const searched: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'vocadb.net') {
      return Response.json({ items: [{
        id: 7788,
        name: 'オーバーライド',
        defaultName: 'オーバーライド',
        additionalNames: 'Override',
        artistString: '吉田夜世',
      }] });
    }
    if (url.hostname === 'arcod.xyz') {
      const q = url.searchParams.get('q') ?? '';
      searched.push(q);
      return Response.json(arcodPayload(q.includes('Override') ? [{
        id: 778899, title: 'Override', performer: { name: '吉田夜世' },
        album: { title: 'Override' }, duration: 139, maximum_bit_depth: 16,
      }] : []));
    }
    if (url.hostname === 'api.qijieya.cn') return Response.json([]);
    if (url.hostname === 'music-api.gdstudio.xyz') return Response.json([]);
    if (url.hostname === 'tracks.monochrome.st') return Response.json({ tracks: [] });
    if (url.hostname === 'discoveryprovider.audius.co') return Response.json({ data: [] });
    if (url.hostname === 'archive.org') return Response.json({ response: { docs: [] } });
    if (url.hostname === 'soundfean-musics.onrender.com') return Response.json({ tracks: [] });
    if (url.hostname === 'qobuz-dll.foreyou.workers.dev' || url.hostname === 'instable.arcod.xyz')
      return Response.json({ tracks: [] });
    throw new Error('Unexpected upstream ' + url.hostname);
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig({}));
    const tracks = await provider.search('オーバーライド', 'LOSSLESS', 'auto');
    assert.ok(searched.some(query => query.includes('Override')));
    assert.ok(tracks.some(track => track.title === 'Override'));
    const payload = JSON.parse(Buffer.from(tracks.find(track => track.title === 'Override')!.upstreamId.slice(9), 'base64url').toString('utf8'));
    assert.equal(payload.vocaDbId, 7788);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
