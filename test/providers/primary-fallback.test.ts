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

test('primary search prefers ArcoD and does not query fallback catalogs when it has results', async () => {
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    assert.equal(url.hostname, 'arcod.xyz');
    assert.equal(url.pathname, '/api/search');
    return Response.json(arcodPayload([{
      id: 1068442,
      title: 'One More Time',
      performer: { name: 'Daft Punk' },
      album: { title: 'Discovery' },
      duration: 320,
      maximum_bit_depth: 24,
    }]));
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig({}));
    const tracks = await provider.search('Daft Punk', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, 'One More Time');
    assert.equal(tracks[0]?.format, 'flac');
    const payload = JSON.parse(Buffer.from(tracks[0]!.upstreamId.slice(9), 'base64url').toString('utf8'));
    assert.equal(payload.source, 'arcod');
    assert.deepEqual(hosts, ['arcod.xyz']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('primary search uses NetEase when ArcoD has no results', async () => {
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === 'arcod.xyz') return Response.json(arcodPayload([]));
    assert.equal(url.hostname, 'music.163.com');
    assert.equal(url.pathname, '/api/search/get');
    assert.equal(init?.method, 'POST');
    const form = new URLSearchParams(String(init?.body ?? ''));
    assert.equal(form.get('s'), 'Numb Linkin Park');
    assert.equal(form.get('type'), '1');
    return Response.json({ result: { songs: [{
      id: 123456,
      name: 'Numb',
      artists: [{ name: 'Linkin Park' }],
      album: { name: 'Meteora' },
      dt: 185000,
    }] } });
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig({}));
    const tracks = await provider.search('Numb Linkin Park', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, 'Numb');
    const payload = JSON.parse(Buffer.from(tracks[0]!.upstreamId.slice(9), 'base64url').toString('utf8'));
    assert.equal(payload.source, 'netease');
    assert.deepEqual(hosts, ['arcod.xyz', 'music.163.com']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('primary search uses Monochrome only after ArcoD and NetEase return no results', async () => {
  const originalFetch = globalThis.fetch;
  const hosts: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    hosts.push(url.hostname);
    if (url.hostname === 'arcod.xyz') return Response.json(arcodPayload([]));
    if (url.hostname === 'music.163.com') return Response.json({ result: { songs: [] } });
    if (url.hostname === 'music-api.gdstudio.xyz') return Response.json([]);
    assert.equal(url.hostname, 'tracks.monochrome.st');
    assert.equal(url.pathname, '/search/tracks');
    return Response.json({ tracks: [{ id: 987654321, title: 'Fallback track', artistNames: ['Test Artist'] }] });
  }) as typeof fetch;

  try {
    const provider = new PrimaryFallbackProvider(loadConfig({}));
    const tracks = await provider.search('Fallback track', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0]?.title, 'Fallback track');
    const payload = JSON.parse(Buffer.from(tracks[0]!.upstreamId.slice(9), 'base64url').toString('utf8'));
    assert.equal(payload.source, 'monochrome');
    assert.deepEqual(hosts, ['arcod.xyz', 'music.163.com', 'music-api.gdstudio.xyz', 'tracks.monochrome.st']);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
