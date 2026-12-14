import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';

const SEARCH_URL = 'https://mobiles.kugou.com/api/v3/search/song';
const RESOLVER = 'https://yy.kxwa.top/lx/api/';
const TIMEOUT_MS = 8500;
const FLAC = [0x66, 0x4c, 0x61, 0x43];

type Row = Record<string, unknown>;

export class KugouProvider implements QobuzProvider {
  // The stream resolver can issue short-lived CDN URLs. Reuse the validated
  // URL between /stream and the subsequent Range requests from the player.
  private readonly streamCache = new Map<string, { stream: QobuzStream; expiresAt: number }>();
  async search(query: string, _quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const url = SEARCH_URL + '?format=json&keyword=' + encodeURIComponent(query) + '&page=1&pagesize=30';
    const response = await fetch(url, {
      headers: { accept: 'application/json,*/*', 'user-agent': browserUA() },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('KUGOU_SEARCH_HTTP_' + response.status);
    const body: unknown = await response.json().catch(() => null);
    if (!isRecord(body) || !(Number(body.status) === 1 || (body.status === undefined && Number(body.errcode ?? 0) === 0)))
      throw new Error('KUGOU_SEARCH_INVALID_RESPONSE');
    const data = isRecord(body.data) ? body.data : {};
    if (!Array.isArray(data.info)) return [];
    const seen = new Set<string>();
    return data.info.flatMap((row): QobuzTrack[] => {
      if (!isRecord(row)) return [];
      const hash = stringValue(row.hash), sqhash = stringValue(row.sqhash);
      const title = stringValue(row.songname) ?? stringValue(row.songname_original);
      if (!hash || !sqhash || !title || !/^[a-f0-9]{16,64}$/i.test(hash) || seen.has(hash)) return [];
      seen.add(hash);
      const duration = positiveNumber(row.duration);
      const cover = isRecord(row.trans_param) ? stringValue(row.trans_param.union_cover) : undefined;
      const artworkURL = kugouArtwork(cover) ?? kugouArtwork(stringValue(row.album_sizable_cover));
      return [{
        // The normal hash can point to MP3; sqhash is the actual Super Quality
        // FLAC file hash and must be sent to the lossless resolver.
        upstreamId: 'kugou:' + sqhash + (duration ? ':' + duration : ''),
        title: cleanText(title), artist: cleanText(stringValue(row.singername) ?? 'Kugou'),
        album: cleanText(stringValue(row.album_name) ?? ''), duration, artworkURL,
        format: 'FLAC', audioQuality: 'LOSSLESS',
      }];
    });
  }

  async getStream(trackId: string, _quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    if (!trackId.startsWith('kugou:')) return null;
    const cached = this.streamCache.get(trackId);
    if (cached && cached.expiresAt > Date.now()) return cached.stream;
    if (cached) this.streamCache.delete(trackId);
    const [hash, durationPart] = trackId.slice(6).split(':');
    const expectedDuration = positiveNumber(durationPart);
    if (!/^[a-f0-9]{16,64}$/i.test(hash)) return null;

    // Ask both documented lossless tiers. Some mirrors do not implement "flac" and
    // others incorrectly return a lossy URL for "hires"; STREAMINFO remains authoritative.
    for (const quality of ['flac24bit', 'hires', 'flac']) {
      try {
        const endpoint = new URL(RESOLVER);
        endpoint.searchParams.set('source', 'kg');
        endpoint.searchParams.set('songmid', hash);
        endpoint.searchParams.set('quality', quality);
        const response = await fetch(endpoint, {
          headers: { accept: 'application/json,*/*', 'user-agent': 'lx-music' },
          redirect: 'follow', signal: AbortSignal.timeout(5500),
        });
        if (!response.ok) continue;
        const body: unknown = await response.json().catch(() => null);
        const doc = isRecord(body) && isRecord(body.data) ? body.data : body;
        if (!isRecord(doc) || (doc.code !== undefined && Number(doc.code) !== 200)) continue;
        if (/^(mp3|aac|m4a|ogg|opus|kgm|mflac)/i.test(String(doc.format ?? ''))) continue;
        const audio = safeKugouUrl(doc.url);
        if (!audio || /\.(mp3|m4a|aac|ogg|opus|kgm|mflac)(?:$|\?)/i.test(audio.pathname + audio.search)) continue;
        const inspected = await inspectFlac(audio, expectedDuration);
        if (!inspected) continue;
        const stream: QobuzStream = {
          url: inspected.url, format: 'flac', codec: 'flac', container: 'flac',
          quality: 'LOSSLESS', manifest: 'none', encrypted: false,
          sampleRate: inspected.sampleRate, bitDepth: inspected.bitDepth, bitrate: inspected.bitrate,
        };
        this.streamCache.set(trackId, { stream, expiresAt: Date.now() + 8 * 60_000 });
        return stream;
      } catch {
        // Try the next lossless tier if this mirror is unavailable or stale.
      }
    }
    return null;
  }
}

function kugouArtwork(value?: string): string | undefined {
  if (!value) return undefined;
  const raw = value.replace(/\{size\}/gi, '400').replace(/^http:\/\//i, 'https://');
  try { const url = new URL(raw); return url.protocol === 'https:' && /(^|\.)kugou\.com$/i.test(url.hostname) ? url.toString() : undefined; }
  catch { return undefined; }
}
function safeKugouUrl(value: unknown): URL | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return isPublicHttpsUrl(url) ? url : undefined;
  } catch { return undefined; }
}
function isPublicHttpsUrl(url: URL): boolean {
  let host = url.hostname.toLowerCase();
  while (host.endsWith(".")) host = host.slice(0, -1);
  const ipv4 = host.split(".");
  const isIpv4 = ipv4.length === 4 && ipv4.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  return url.protocol === 'https:' && host.includes('.') && host !== 'localhost' &&
    !host.endsWith('.localhost') && !host.endsWith('.local') && !host.endsWith('.internal') &&
    !isIpv4 && !host.includes(':');
}

function cleanText(value: string): string {
  return value.replace(/&amp;/gi, '&').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'").replace(/&nbsp;/gi, ' ').replace(/<[^>]*>/g, '').trim();
}
function positiveNumber(value: unknown): number | undefined {
  const n = Number(value); return Number.isFinite(n) && n > 0 ? Math.round(n) : undefined;
}
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' || typeof value === 'number' ? String(value).trim() || undefined : undefined;
}
function isRecord(value: unknown): value is Row { return typeof value === 'object' && value !== null; }
function browserUA(): string {
  return 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36';
}
async function inspectFlac(url: URL, expectedDuration?: number): Promise<{ url: string; sampleRate: number; bitDepth: number; bitrate?: number } | null> {
  const response = await fetch(url, {
    headers: {
      Range: 'bytes=0-41', accept: 'audio/*,application/octet-stream,*/*',
      'user-agent': browserUA(), referer: 'https://www.kugou.com/', origin: 'https://www.kugou.com',
    },
    redirect: 'follow', signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const finalUrl = new URL(response.url || url);
  if ((!response.ok && response.status !== 206) || !safeKugouUrl(finalUrl.toString())) {
    await response.body?.cancel(); return null;
  }
  const reader = response.body?.getReader();
  if (!reader) return null;
  const bytes: number[] = [];
  try {
    while (bytes.length < 42) {
      const part = await reader.read(); if (part.done) break;
      for (const byte of part.value) { bytes.push(byte); if (bytes.length === 42) break; }
    }
  } finally { await reader.cancel().catch(() => undefined); }
  if (bytes.length < 42 || !FLAC.every((b, i) => bytes[i] === b)) return null;
  const packed = (BigInt(bytes[18]) << 56n) | (BigInt(bytes[19]) << 48n) |
    (BigInt(bytes[20]) << 40n) | (BigInt(bytes[21]) << 32n) |
    (BigInt(bytes[22]) << 24n) | (BigInt(bytes[23]) << 16n) |
    (BigInt(bytes[24]) << 8n) | BigInt(bytes[25]);
  const sampleRate = Number((packed >> 44n) & 0xfffffn);
  const bitDepth = Number(((packed >> 36n) & 31n) + 1n);
  const totalSamples = Number(packed & 0xfffffffffn);
  if (!sampleRate || !totalSamples || ![16, 20, 24, 32].includes(bitDepth)) return null;
  const duration = totalSamples / sampleRate;
  if (expectedDuration && Math.abs(duration - expectedDuration) > Math.max(5, expectedDuration * 0.03)) return null;
  const match = response.headers.get('content-range')?.match(/\/(\d+)$/);
  const size = match ? Number(match[1]) : positiveNumber(response.headers.get('content-length'));
  return { url: finalUrl.toString(), sampleRate, bitDepth, bitrate: size ? Math.round(size * 8 / duration / 1000) : undefined };
}
