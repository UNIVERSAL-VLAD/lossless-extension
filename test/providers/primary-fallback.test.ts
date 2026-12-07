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
