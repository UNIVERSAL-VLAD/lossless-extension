import { readShared, writeShared } from '../shared-cache.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';

const ROOT = 'https://data.kouzu.in/api/v1';
const QUOTA_PAUSE_MS = 10 * 60_000;
// After two failures in a row Muzo rests this long, and twice as long after each further one.
// The first request after a pause finds out whether it is back.
const OUTAGE_PAUSE_MS = 2 * 60_000;
const MAX_OUTAGE_PAUSE_MS = 30 * 60_000;
const PAUSE_KEY = 'muzo-pause';
const TIMEOUT_MS = 8000;
const RESOLVED_TTL_MS = 6 * 60 * 60_000;
// Muzo lists many songs it has no FLAC for. Asking again costs a credit and time.
const MISSING_TTL_MS = 6 * 60 * 60_000;
const BAD_LINK_TTL_MS = 60 * 60_000;
const FLAC = [0x66, 0x4c, 0x61, 0x43];

type Row = Record<string, unknown>;
type LosslessLookup = { format?: unknown; url?: unknown; urls?: unknown };

export class MuzoProvider implements QobuzProvider {
  private readonly resolvedFlac = new Map<string, { url: string; expiresAt: number }>();

  private readonly missingFlac = new Map<string, number>();
  private pause = { until: 0, failures: 0 };

  constructor(private readonly apiKey?: string) {}

  async search(query: string, _quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const url = new URL(ROOT + '/ytm/search');
    url.searchParams.set('q', query);
    url.searchParams.set('filter', 'all');
    const response = await this.request(url);
    const body: unknown = response.ok ? await response.json().catch(() => null) : null;
    if (!isRecord(body) || !Array.isArray(body.sections)) {
      this.rest(response.status);
      throw new Error(response.ok ? 'MUZO_SEARCH_INVALID_RESPONSE' : 'MUZO_API_HTTP_' + response.status);
    }
    this.recovered();
    const rows: Row[] = [];
    if (isRecord(body.topResult) && body.topResult.type === 'song') rows.push(body.topResult);
    for (const section of body.sections) {
      if (isRecord(section) && Array.isArray(section.items))
        for (const item of section.items) if (isRecord(item) && item.type === 'song') rows.push(item);
    }
    const seen = new Map<string, QobuzTrack>();
    const tracks = rows.flatMap((row): QobuzTrack[] => {
      const subtitle = stringValue(row.subtitle);
      const id = stringValue(row.videoId) ?? stringValue(row.id);
      const title = stringValue(row.title);
      const artists = Array.isArray(row.artists) ? row.artists : row.artist;
      const suppliedArtist = artistNames(artists);
      // Search responses can label a video as a song and put the generic
      // "Video" label in subtitle/artist instead of a real performer.
      if (isVideoResult(row, subtitle, suppliedArtist)) return [];
      if (!id || !/^[A-Za-z0-9_-]{11}$/.test(id) || !title) return [];
      const duration = positive(row.durationSeconds) ?? parseDuration(row.duration) ?? parseDuration(subtitle?.split(/[•·]/).pop());
      const known = seen.get(id);
      if (known) {
        // The top result repeats a listed song, often without its length.
        known.duration ??= duration;
        return [];
      }
      const subtitleArtist = subtitle?.replace(/^Song\s*[•·]\s*/i, '').split(/[•·]/)[0]?.trim();
      const artist = suppliedArtist ?? (isGenericArtistLabel(subtitleArtist) ? undefined : subtitleArtist);
      const thumbs = Array.isArray(row.thumbnails) ? row.thumbnails : [];
      const artworkURL = thumbs.filter(isRecord).map(x => stringValue(x.url)).find((x): x is string => !!x && safeHttps(x));
      const track: QobuzTrack = {
        upstreamId: 'muzo:' + id, title, artist: artist || undefined,
        duration, artworkURL, format: 'flac', audioQuality: 'LOSSLESS',
      };
      seen.set(id, track);
      return [track];
    });
    if (!tracks.length) logEmptySearch(body, rows.length);
    return tracks;
  }

  async getStream(trackId: string, _quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    const id = this.id(trackId);
    if (!id) return null;
    const url = await this.resolveLosslessUrl(id);
    if (!url) return null;
    return { url, format: 'flac', codec: 'flac', container: 'flac',
      quality: 'LOSSLESS', manifest: 'none', encrypted: false };
  }

  async fetchAudio(trackId: string, request: Request, resolvedUrl?: string): Promise<Response> {
    const id = this.id(trackId);
    if (!id) return new Response('Not found', { status: 404 });

    // Prefer the exact URL already selected and FLAC-probed by /stream. CDN links
    // expire, so when it stops working resolve the same Muzo ID once more.
    const range = request.headers.get('Range') ?? undefined;
    const open = async (url: string | null): Promise<Response | null> => {
      if (!url) return null;
      const response = await this.fetchCdn(url, request.method, range).catch(() => null);
      if (response?.ok || response?.status === 416) return response;
      await response?.body?.cancel();
      return null;
    };
    let upstream = await open(resolvedUrl ?? await this.resolveLosslessUrl(id));
    if (!upstream) {
      this.resolvedFlac.delete(id);
      upstream = await open(await this.resolveLosslessUrl(id, true));
    }
    if (!upstream) return Response.json({ error: 'Muzo FLAC rendition unavailable' }, { status: 502 });

    const contentType = upstream.headers.get('Content-Type');
    if (upstream.ok && contentType && !contentType.toLowerCase().startsWith('audio/flac') &&
        !contentType.toLowerCase().includes('application/octet-stream')) {
      await upstream.body?.cancel();
      return Response.json({ error: 'Muzo returned a non-FLAC audio format', contentType }, { status: 502 });
    }

    const responseHeaders = new Headers({
      'Content-Type': 'audio/flac',
      'Accept-Ranges': upstream.headers.get('Accept-Ranges') ?? (upstream.status === 206 ? 'bytes' : 'none'),
      'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Accept-Ranges, Content-Length, Content-Range',
      'Content-Disposition': 'inline', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    });
    for (const name of ['Content-Length', 'Content-Range', 'ETag', 'Last-Modified'])
      if (upstream.headers.has(name) && !(name === 'Content-Length' && upstream.headers.has('Content-Encoding')))
        responseHeaders.set(name, upstream.headers.get(name)!);
    return new Response(request.method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers: responseHeaders });
  }

  private async resolveLosslessUrl(id: string, renew = false): Promise<string | null> {
    const cached = this.resolvedFlac.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached.url;
    if (cached) this.resolvedFlac.delete(id);

    // Another Worker instance may have paid for this lookup already. The link is
    // probed again, so an expired one costs a lookup and never a failed song.
    if (!renew && (this.missingFlac.get(id) ?? 0) > Date.now()) return null;
    const [shared, missing] = renew ? [] : await Promise.all([
      readShared<{ url: string; expiresAt: number }>('muzo-flac:' + id), readShared<{ expiresAt: number }>('muzo-missing:' + id)]);
    if (shared && shared.expiresAt > Date.now() && URL.canParse(shared.url) && isSafeCdnUrl(new URL(shared.url)) &&
        await this.probeFlac(new URL(shared.url)).catch(() => false)) {
      this.resolvedFlac.set(id, shared);
      return shared.url;
    }

    if (missing && missing.expiresAt > Date.now()) {
      this.missingFlac.set(id, missing.expiresAt);
      return null;
    }
    const startedAt = Date.now();
    const endpoint = new URL(ROOT + '/stream/lossless');
    endpoint.searchParams.set('id', id);
    const response = await this.request(endpoint).catch((error: Error) => error);
    if (response instanceof Error) return this.unavailable(id, response.message);
    // A 404 means that this song has no FLAC. Anything else is trouble at Muzo.
    if (response.status === 404) return this.unavailable(id, 'HTTP 404', MISSING_TTL_MS);
    const body = response.ok ? await response.json().catch(() => null) as LosslessLookup | null : null;
    if (!body) {
      this.rest(response.status);
      return this.unavailable(id, 'HTTP ' + response.status);
    }
    this.recovered();
    const lookupMs = Date.now() - startedAt;
    if (typeof body.format !== 'string' || body.format.toLowerCase() !== 'flac') return this.unavailable(id, 'format ' + String(body.format), MISSING_TTL_MS);
    const candidates = [
      ...(Array.isArray(body.urls) ? body.urls : []),
      body.url,
    ].filter((value): value is string => typeof value === 'string');
    const seen = new Set<string>();

    for (const candidate of candidates) {
      let url: URL;
      try { url = new URL(candidate); } catch { continue; }
      if (!isSafeCdnUrl(url) || seen.has(url.toString())) continue;
      seen.add(url.toString());
      if (await this.probeFlac(url)) {
        const value = url.toString();
        const resolved = { url: value, expiresAt: Date.now() + RESOLVED_TTL_MS };
        this.resolvedFlac.set(id, resolved);
        writeShared('muzo-flac:' + id, resolved, RESOLVED_TTL_MS);
        console.log(JSON.stringify({ level: 'info', code: 'MUZO_STREAM_TIMING', lookupMs, probeMs: Date.now() - startedAt - lookupMs }));
        return value;
      }
    }
    return this.unavailable(id, 'no link returned FLAC data', BAD_LINK_TTL_MS);
  }

  /** Muzo lists songs it has no FLAC for, so record why one could not be played. */
  private unavailable(id: string, reason: string, rememberMs = 0): null {
    if (rememberMs) {
      if (this.missingFlac.size >= 1000) this.missingFlac.clear();
      this.missingFlac.set(id, Date.now() + rememberMs);
      writeShared('muzo-missing:' + id, { expiresAt: Date.now() + rememberMs }, rememberMs);
    }
    console.warn(JSON.stringify({ level: 'warn', code: 'MUZO_FLAC_UNAVAILABLE', id, reason }));
    return null;
  }

  private async probeFlac(url: URL): Promise<boolean> {
    const response = await this.fetchCdn(url.toString(), 'GET', 'bytes=0-3', AbortSignal.timeout(12000));
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel();
      return false;
    }
    const reader = response.body?.getReader();
    if (!reader) return false;
    const bytes: number[] = [];
    try {
      while (bytes.length < 4) {
        const part = await reader.read();
        if (part.done) break;
        for (const byte of part.value) { bytes.push(byte); if (bytes.length === 4) break; }
      }
    } finally { await reader.cancel().catch(() => undefined); }
    return bytes.length === 4 && FLAC.every((byte, index) => bytes[index] === byte);
  }

  private async fetchCdn(value: string, method: string, range?: string, signal?: AbortSignal): Promise<Response> {
    const key = this.key();
    let url = new URL(value);
    for (let hop = 0; hop <= 4; hop++) {
      if (!isSafeCdnUrl(url)) throw new Error('MUZO_STREAM_REDIRECT_UNSAFE');
      const headers = new Headers({ 'Authorization': 'Bearer ' + key, 'Accept-Encoding': 'identity' });
      if (range) headers.set('Range', range);
      const response = await fetch(url, { method, headers, redirect: 'manual', signal });
      if (![301, 302, 303, 307, 308].includes(response.status)) return response;
      const location = response.headers.get('Location');
      await response.body?.cancel();
      if (!location || hop === 4) throw new Error('MUZO_STREAM_REDIRECT_INVALID');
      url = new URL(location, url);
    }
    throw new Error('MUZO_STREAM_TOO_MANY_REDIRECTS');
  }

  private id(trackId: string): string | undefined {
    const id = trackId.startsWith('muzo:') ? trackId.slice(5) : '';
    return /^[A-Za-z0-9_-]{11}$/.test(id) ? id : undefined;
  }
  private key(): string {
    if (!this.apiKey?.trim()) throw new Error('MUZO_API_KEY_MISSING');
    return this.apiKey.trim();
  }
  /** Every API call, unless Muzo is out of quota or down. All instances share the pause. */
  private async request(url: URL): Promise<Response> {
    const headers = { 'X-API-Key': this.key(), accept: 'application/json' };
    if (this.pause.until <= Date.now()) {
      const shared = await readShared<{ until: number; failures: number }>(PAUSE_KEY);
      if (shared && (shared.until > this.pause.until || shared.failures > this.pause.failures)) this.pause = shared;
    }
    if (this.pause.until > Date.now()) throw new Error('MUZO_PAUSED');
    let response: Response;
    try { response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) }); }
    catch (error) { this.rest(); throw error; }
    if (!response.ok) await response.body?.cancel();
    return response;
  }

  private recovered(): void {
    if (!this.pause.failures) return;
    this.pause = { until: 0, failures: 0 };
    writeShared(PAUSE_KEY, this.pause, 2 * MAX_OUTAGE_PAUSE_MS);
  }

  /** Stop asking for a while, so that songs do not wait for a Muzo that cannot answer. */
  private rest(status?: number): void {
    const failures = this.pause.failures + 1;
    // A single failure may be a hiccup.
    const ms = status === 429 ? QUOTA_PAUSE_MS : failures < 2 ? 0 : Math.min(OUTAGE_PAUSE_MS * 2 ** (failures - 2), MAX_OUTAGE_PAUSE_MS);
    this.pause = { until: Date.now() + ms, failures };
    // Kept longer than the pause itself, so that the next failure is counted on top.
    writeShared(PAUSE_KEY, this.pause, 2 * MAX_OUTAGE_PAUSE_MS);
    console.warn(JSON.stringify({ level: 'warn', code: 'MUZO_RESTING', seconds: ms / 1000, failures, status: status ?? null }));
  }
}

/** Shows whether Muzo found nothing or only answered with types this addon skips. */
function logEmptySearch(body: Row, songs: number): void {
  const items = (body.sections as unknown[]).flatMap(section => isRecord(section) && Array.isArray(section.items) ? section.items : []);
  const types: Record<string, number> = {};
  for (const item of items) {
    const type = isRecord(item) ? String(item.type).slice(0, 20) : 'invalid';
    types[type] = (types[type] ?? 0) + 1;
  }
  console.warn(JSON.stringify({ level: 'warn', code: 'MUZO_SEARCH_EMPTY', songs, types,
    top: isRecord(body.topResult) ? String(body.topResult.type).slice(0, 20) : null, keys: Object.keys(body).slice(0, 12) }));
}

function isVideoResult(row: Row, subtitle?: string, artist?: string): boolean {
  const labels = [row.type, row.resultType, row.itemType, row.category]
    .filter((value): value is string => typeof value === 'string')
    .map(value => value.trim().toLowerCase());
  return labels.some(value => value === 'video' || value.includes('video')) ||
    isGenericArtistLabel(subtitle) || isGenericArtistLabel(artist);
}

function isGenericArtistLabel(value?: string): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  // Video labels may include duration or other metadata after a separator.
  // "Song • Artist", however, is a valid Muzo subtitle format.
  return /^(video|music video|official video)(?:\s*[•·|].*)?$/i.test(normalized) ||
    /^(song|album|artist|music)$/i.test(normalized);
}

function artistNames(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const names = value.map(x => typeof x === 'string' ? x.trim() : isRecord(x) ? stringValue(x.name) : undefined)
      .filter((x): x is string => !!x);
    return names.length ? names.join(', ') : undefined;
  }
  return isRecord(value) ? stringValue(value.name) : stringValue(value);
}
function positive(value: unknown): number | undefined {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}
function parseDuration(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const m = /^(\d+):(\d{2})$/.exec(value.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : undefined;
}
function safeHttps(value: string): boolean {
  try { return new URL(value).protocol === 'https:'; } catch { return false; }
}
function isRecord(value: unknown): value is Row { return typeof value === 'object' && value !== null; }
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() :
    typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

function isSafeCdnUrl(url: URL): boolean {
  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  const labels = host.split('.');
  const isIpLiteral = labels.length === 4 && labels.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  return url.protocol === 'https:' && host.includes('.') && !isIpLiteral &&
    !host.endsWith('.localhost') && !host.endsWith('.local') && !host.endsWith('.internal') &&
    host !== 'localhost';
}
