import test from 'node:test';
import assert from 'node:assert/strict';
import { KuwoProvider } from '../src/providers/kuwo.js';
import { KugouProvider } from '../src/providers/kugou.js';
import worker from '../src/worker.js';

function flacHeader(sampleRate = 44100, bitDepth = 16, duration = 180): Uint8Array {
  const bytes = new Uint8Array(42);
  bytes.set([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22], 0);
  bytes[8] = 0x10; bytes[9] = 0x00; bytes[10] = 0x10; bytes[11] = 0x00;
  const totalSamples = BigInt(sampleRate * duration);
  const packed = (BigInt(sampleRate) << 44n) | (1n << 41n) |
    (BigInt(bitDepth - 1) << 36n) | totalSamples;
  for (let i = 0; i < 8; i++) bytes[18 + i] = Number((packed >> BigInt((7 - i) * 8)) & 0xffn);
  return bytes;
}

function json(data: unknown): Response {
  return new Response(JSON.stringify(data), { status: 200, headers: { 'content-type': 'application/json' } });
}

test('Kuwo returns only FLAC catalog rows and verifies the resolved STREAMINFO', async () => {
  const originalFetch = globalThis.fetch;
  const header = flacHeader(96000, 24, 180);
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input); calls.push(url);
    if (url.includes('search.kuwo.cn/r.s')) {
      return new Response(JSON.stringify({ abslist: [
        { DC_TARGETID: '12345', MUSICRID: 'MUSIC_99999', SONGNAME: 'Lights&amp;nbsp;(Remix)', ARTIST: 'The&amp;nbsp;Weeknd////&amp;Guest Artist///Third Artist', ALBUM: 'After&amp;amp;nbsp;Hours', web_albumpic_short: '120/album/cover.jpg', DURATION: '180', FORMATS: 'ALFLAC', MINFO: 'format:flac,size:30Mb' },
        { DC_TARGETID: '12346', SONGNAME: 'Lossy only', ARTIST: 'Demo Artist', DURATION: '180', FORMATS: 'MP3', MINFO: 'format:mp3,size:8Mb' },
      ] }), { status: 200 });
    }
    if (url.includes('yy.kxwa.top/lx/api')) {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('songmid'), '12345');
      return json({ code: 200, format: 'flac', url: 'https://kwcdn.kuwo.cn/audio/test.flac' });
    }
    if (url.includes('kwcdn.kuwo.cn/audio/test.flac')) {
      return new Response(header, { status: 206, headers: { 'content-range': 'bytes 0-41/30000000', 'content-type': 'audio/flac' } });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new KuwoProvider();
    const tracks = await provider.search('Aurora Demo Artist', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].upstreamId, 'kuwo:12345:99999:180');
    assert.equal(tracks[0].title, 'Lights (Remix)');
    assert.equal(tracks[0].artist, 'The Weeknd, Guest Artist, Third Artist');
    assert.equal(tracks[0].album, 'After Hours');
    assert.equal(tracks[0].artworkURL, 'https://img2.kuwo.cn/star/albumcover/300/album/cover.jpg');
    const stream = await provider.getStream(tracks[0].upstreamId, 'LOSSLESS', 'auto');
    assert.equal(stream?.codec, 'flac');
    assert.equal(stream?.sampleRate, 96000);
    assert.equal(stream?.bitDepth, 24);
    assert.equal(calls.some(url => url.includes('source=kw')), true);
  } finally { globalThis.fetch = originalFetch; }
});

test('Kuwo audio proxy reuses the URL resolved by /stream instead of resolving twice', async () => {
  const originalFetch = globalThis.fetch;
  const header = flacHeader(44100, 16, 180);
  let resolverCalls = 0;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('search.kuwo.cn/r.s')) {
      return json({ abslist: [{
        DC_TARGETID: 'dc-12345', MUSICRID: 'MUSIC_99999', SONGNAME: 'Playback',
        ARTIST: 'Demo Artist', DURATION: '180', FORMATS: 'ALFLAC',
      }] });
    }
    if (url.includes('yy.kxwa.top/lx/api') || url.includes('musicapi.haitangw.net') || url.includes('music.nxinxz.com')) {
      resolverCalls++;
      return json({ code: 200, data: { url: 'https://kwcdn.kuwo.cn/audio/playback.flac' } });
    }
    if (url.includes('kwcdn.kuwo.cn/audio/playback.flac')) {
      return new Response(header, { status: 206, headers: {
        'content-range': 'bytes 0-41/30000000', 'content-type': 'audio/flac', 'accept-ranges': 'bytes',
      } });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    const env = { QOBUZ_ID_SECRET: 'test-secret' };
    const search = await worker.fetch(new Request('https://example.workers.dev/s/search?q=Playback&quality=LOSSLESS'), env);
    const data = await search.json() as { tracks: Array<{ id: string }> };
    assert.equal(data.tracks.length, 1);
    const trackId = data.tracks[0].id;
    const streamResponse = await worker.fetch(new Request(
      'https://example.workers.dev/s/stream/' + encodeURIComponent(trackId) + '?quality=LOSSLESS',
    ), env);
    assert.equal(streamResponse.status, 200);
    const rendition = await streamResponse.json() as { url: string };
    assert.match(rendition.url, /ticket=/);
    const resolverCallsAfterStream = resolverCalls;
    const audio = await worker.fetch(new Request(rendition.url, { headers: { Range: 'bytes=0-41' } }), env);
    assert.equal(audio.status, 206);
    assert.equal(resolverCalls, resolverCallsAfterStream);
  } finally { globalThis.fetch = originalFetch; }
});

test('Kuwo JSON mirrors receive MUSICRID while the LX resolver receives DC_TARGETID', async () => {
  const originalFetch = globalThis.fetch;
  const header = flacHeader(44100, 16, 180);
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input); calls.push(url);
    if (url.includes('search.kuwo.cn/r.s')) {
      return json({ abslist: [{
        DC_TARGETID: 'dc-12345', MUSICRID: 'MUSIC_99999', SONGNAME: 'Playback',
        ARTIST: 'Demo Artist', DURATION: '180', FORMATS: 'ALFLAC',
      }] });
    }
    if (url.includes('yy.kxwa.top/lx/api')) {
      assert.equal(new URL(url).searchParams.get('songmid'), 'dc-12345');
      return new Response(null, { status: 503 });
    }
    if (url.includes('musicapi.haitangw.net')) {
      assert.equal(new URL(url).searchParams.get('id'), '99999');
      return json({ code: 200, data: { url: 'https://kwcdn.kuwo.cn/audio/playback.flac' } });
    }
    if (url.includes('kwcdn.kuwo.cn/audio/playback.flac')) {
      return new Response(header, { status: 206, headers: { 'content-range': 'bytes 0-41/30000000' } });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new KuwoProvider();
    const [track] = await provider.search('Playback', 'LOSSLESS', 'auto');
    assert.equal(track.upstreamId, 'kuwo:dc-12345:99999:180');
    const stream = await provider.getStream(track.upstreamId, 'LOSSLESS', 'auto');
    assert.equal(stream?.codec, 'flac');
    assert.equal(calls.some(url => url.includes('id=99999')), true);
  } finally { globalThis.fetch = originalFetch; }
});

test('Kuwo rejects a resolver result that is not a real FLAC stream', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('yy.kxwa.top/lx/api')) return json({ code: 200, format: 'mp3', url: 'https://kwcdn.kuwo.cn/audio/not-flac.mp3' });
    if (url.includes('haitangw.net')) return json({ code: 200, data: { url: 'https://kwcdn.kuwo.cn/audio/not-flac.mp3' } });
    if (url.includes('nxinxz.com')) return json({ code: 200, data: { url: 'https://kwcdn.kuwo.cn/audio/not-flac.mp3' } });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal(await new KuwoProvider().getStream('kuwo:12345', 'LOSSLESS', 'auto'), null);
  } finally { globalThis.fetch = originalFetch; }
});

test('Kugou filters MP3-only rows and verifies real FLAC before returning a stream', async () => {
  const originalFetch = globalThis.fetch;
  const header = flacHeader(44100, 16, 200);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('mobiles.kugou.com/api/v3/search/song')) {
      assert.equal(url.includes('keyword=Amber%20Horizon'), true);
      return json({ status: 1, data: { info: [
        { hash: 'aa11bb22cc33dd44ee55ff6677889900', sqhash: '11223344556677889900aabbccddeeff', songname: 'Amber Horizon', singername: 'Demo Duo', duration: 200, sqfilesize: 25000000 },
        { hash: 'bb11bb22cc33dd44ee55ff6677889900', sqhash: '', songname: 'MP3 only', singername: 'Demo Duo', duration: 200 },
      ] } });
    }
    if (url.includes('yy.kxwa.top/lx/api')) {
      const parsed = new URL(url);
      assert.equal(parsed.searchParams.get('songmid'), 'aa11bb22cc33dd44ee55ff6677889900');
      assert.equal(parsed.searchParams.get('quality'), 'flac24bit');
      return json({ code: 200, format: 'flac', url: 'https://cdn.example.net/audio/amber.flac' });
    }
    if (url.includes('cdn.example.net/audio/amber.flac')) {
      return new Response(header, { status: 206, headers: { 'content-range': 'bytes 0-41/25000000', 'content-type': 'audio/flac' } });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    const provider = new KugouProvider();
    const tracks = await provider.search('Amber Horizon', 'LOSSLESS', 'auto');
    assert.equal(tracks.length, 1);
    assert.equal(tracks[0].upstreamId, 'kugou:aa11bb22cc33dd44ee55ff6677889900:11223344556677889900aabbccddeeff:200::');
    const stream = await provider.getStream(tracks[0].upstreamId, 'LOSSLESS', 'auto');
    assert.equal(stream?.codec, 'flac');
    assert.equal(stream?.sampleRate, 44100);
    assert.equal(stream?.bitDepth, 16);
  } finally { globalThis.fetch = originalFetch; }
});


test('Kugou upgrades HTTP URLs from Kugou-owned CDNs to HTTPS before probing', async () => {
  const originalFetch = globalThis.fetch;
  const header = flacHeader(44100, 16, 200);
  const requested: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    requested.push(url);
    if (url.includes('yy.kxwa.top/lx/api')) return json({
      code: 200, format: 'flac',
      url: 'http://fsandroid.tx.kugou.com/down/amber.flac',
    });
    if (url.includes('https://fsandroid.tx.kugou.com/down/amber.flac')) {
      return new Response(header, { status: 206, headers: { 'content-range': 'bytes 0-41/25000000', 'content-type': 'audio/flac' } });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    const stream = await new KugouProvider().getStream(
      'kugou:aa11bb22cc33dd44ee55ff6677889900:11223344556677889900aabbccddeeff:200::',
      'LOSSLESS', 'auto',
    );
    assert.equal(stream?.codec, 'flac');
    assert.equal(stream?.url, 'https://fsandroid.tx.kugou.com/down/amber.flac');
    assert.equal(requested.some(url => url.startsWith('http://fsandroid.')), false);
  } finally { globalThis.fetch = originalFetch; }
});

test('Kugou does not accept a lossy or encrypted resolver response', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('yy.kxwa.top/lx/api')) return json({ code: 200, format: 'kgm', url: 'https://fsandroid.tx.kugou.com/down/track.kgm' });
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal(await new KugouProvider().getStream('kugou:11223344556677889900aabbccddeeff', 'LOSSLESS', 'auto'), null);
  } finally { globalThis.fetch = originalFetch; }
});

test('Kuwo and Kugou reject short previews when catalog duration is known', async () => {
  const originalFetch = globalThis.fetch;
  const short = flacHeader(44100, 16, 30);
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('yy.kxwa.top/lx/api')) {
      if (url.includes('source=kw')) return json({ code: 200, format: 'flac', url: 'https://kwcdn.kuwo.cn/audio/preview.flac' });
      return json({ code: 200, format: 'flac', url: 'https://fsandroid.tx.kugou.com/down/preview.flac' });
    }
    if (url.includes('preview.flac')) {
      return new Response(short, { status: 206, headers: { 'content-range': 'bytes 0-41/4000000', 'content-type': 'audio/flac' } });
    }
    return new Response(null, { status: 404 });
  }) as typeof fetch;
  try {
    assert.equal(await new KuwoProvider().getStream('kuwo:12345:180', 'LOSSLESS', 'auto'), null);
    assert.equal(await new KugouProvider().getStream('kugou:aa11bb22cc33dd44ee55ff6677889900:11223344556677889900aabbccddeeff:200::', 'LOSSLESS', 'auto'), null);
  } finally { globalThis.fetch = originalFetch; }
});

test('Kuwo and Kugou are registered as separate Echo addon routes', async () => {
  const env = { QOBUZ_ID_SECRET: 'test-secret' };
  const kuwo = await worker.fetch(new Request('https://example.workers.dev/s'), env);
  const kugou = await worker.fetch(new Request('https://example.workers.dev/t'), env);
  assert.equal(kuwo.status, 200);
  assert.equal(kugou.status, 200);
  assert.equal((await kuwo.json()).name, 'Kuwo FLAC');
  assert.equal((await kugou.json()).name, 'Kugou FLAC');
  const kuwoPage = await worker.fetch(new Request('https://example.workers.dev/s/web'), env);
  const kugouPage = await worker.fetch(new Request('https://example.workers.dev/t/web'), env);
  assert.equal(kuwoPage.status, 200);
  assert.equal(kugouPage.status, 200);
});

test('Kuwo turns backslash/slash runs between artists into commas', async () => {
  const body = JSON.stringify({ abslist: [{
    DC_TARGETID: '123', SONGNAME: 'H', ARTIST: 'RB Capone\\\\\\&Matusi', ALBUM: 'x', FORMATS: 'FLAC', DURATION: '200',
  }] });
  const orig = globalThis.fetch;
  globalThis.fetch = (async () => new Response(body)) as typeof fetch;
  try {
    const [track] = await new KuwoProvider().search('h', 'LOSSLESS', 'auto');
    assert.equal(track.artist, 'RB Capone, Matusi');
  } finally { globalThis.fetch = orig; }
});


test('root addon manifest remains available after enabling Kugou fallback', async () => {
  const env = { QOBUZ_ID_SECRET: 'test-secret', MUZO_API_KEY: 'test-key' };
  const response = await worker.fetch(new Request('https://example.workers.dev/manifest.json'), env);
  assert.equal(response.status, 200);
  const manifest = await response.json() as { name?: string; resources?: string[] };
  assert.equal(manifest.name, 'Lossless');
  assert.deepEqual(manifest.resources, ['search', 'stream']);
});
