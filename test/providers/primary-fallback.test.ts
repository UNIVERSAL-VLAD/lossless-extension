import test from 'node:test';
import assert from 'node:assert/strict';
import { normalizeTrackText } from '../../src/providers/primary-fallback.js';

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
