import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { QobuzDlProvider } from './qobuzdl.js';
import { InstableProvider } from './instable.js';

type Obj = Record<string, unknown>;
type Source = 'qobuzdl' | 'instable' | 'arcod' | 'qobuzmirror' | 'audius' | 'archive' | 'jamendo';
const FLAC_SIGNATURE = [0x66, 0x4c, 0x61, 0x43];
const FAST_TIMEOUT_MS = 4500;

export class PublicFallbackProvider implements QobuzProvider {
  private readonly meta = new Map<string, QobuzTrack>();
  private readonly fastConfig: Config;
  private readonly qobuzDl: QobuzDlProvider;
  private readonly instable: InstableProvider;

  constructor(private readonly config: Config) {
    this.fastConfig = { ...config, requestTimeoutMs: Math.min(config.requestTimeoutMs, FAST_TIMEOUT_MS), upstreamRetries: 0 };
    this.qobuzDl = new QobuzDlProvider(this.fastConfig);
    this.instable = new InstableProvider(this.fastConfig);
  }

  async search(query: string, quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const attempts: Array<Record<string, unknown>> = [];
    const results = await this.searchSources(query, quality, undefined, attempts);
    const rows: QobuzTrack[] = [];
    for (const row of results) {
      this.meta.set(row.upstreamId, row);
      rows.push({ ...row, upstreamId: JSON.stringify({ sourceId: row.upstreamId, title: row.title, artist: row.artist, duration: row.duration }) });
    }
    if (!rows.length) throw new AppError(404, 'No verified FLAC search results were found', true, 'FLAC_SEARCH_EMPTY', { stage: 'search', attempts });
    return rows;
  }

  async getStream(id: string, quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    const attempts: Array<Record<string, unknown>> = [];
    try { return await withTimeout(this.getStreamWithFallback(id, quality, attempts), 8000); }
    catch (error) {
      if (error instanceof AppError) throw error;
      const timedOut = error instanceof Error && /timeout/i.test(error.message);
      throw new AppError(timedOut ? 504 : 502,
        timedOut ? 'FLAC stream resolution exceeded the 8-second limit' : 'FLAC stream resolution failed',
        true, timedOut ? 'FLAC_STREAM_TIMEOUT' : 'FLAC_STREAM_INTERNAL_ERROR',
        { stage: 'stream_resolution', attempts, cause: safeError(error) });
    }
  }

  private async getStreamWithFallback(id: string, quality: Quality, attempts: Array<Record<string, unknown>>): Promise<QobuzStream | null> {
    let sourceId = id, meta = this.meta.get(id);
    try {
      const saved = JSON.parse(id) as { sourceId?: string; title?: string; artist?: string; duration?: number };
      if (typeof saved.sourceId === 'string') { sourceId = saved.sourceId; meta = { upstreamId: saved.sourceId, title: saved.title ?? '', artist: saved.artist, duration: saved.duration }; }
    } catch {}
    const split = sourceId.indexOf(':');
    if (split < 1) throw new AppError(400, 'The selected track ID is malformed', true, 'TRACK_ID_MALFORMED', { stage: 'stream_id' });
    const source = sourceId.slice(0, split) as Source, raw = sourceId.slice(split + 1);
    try {
      const own = await this.resolve(source, raw, quality);
      attempts.push({ source, stage: 'direct_stream', result: own ? 'success' : 'rejected', code: own ? 'FLAC_STREAM_VERIFIED' : 'FLAC_STREAM_NOT_VERIFIED' });
      if (own) return own;
    } catch (error) { attempts.push({ source, stage: 'direct_stream', result: 'error', code: safeError(error) }); }
    if (!meta) throw new AppError(502, 'Track metadata was missing, so cross-source fallback could not run', true, 'TRACK_METADATA_MISSING', { stage: 'stream_fallback', attempts });
    const alternatives = await this.searchSources([meta.artist, meta.title].filter(Boolean).join(' '), quality, source, attempts);
    const matches = alternatives.filter(row => same(row, meta!));
    if (!matches.length) attempts.push({ stage: 'match', result: 'empty', code: 'NO_EXACT_CROSS_SOURCE_MATCH' });
    for (const match of matches) {
      const index = match.upstreamId.indexOf(':');
      if (index < 1) { attempts.push({ stage: 'alternative_id', result: 'error', code: 'ALTERNATIVE_ID_MALFORMED' }); continue; }
      const candidateSource = match.upstreamId.slice(0, index) as Source;
      try {
        const stream = await this.resolve(candidateSource, match.upstreamId.slice(index + 1), quality);
        attempts.push({ source: candidateSource, stage: 'alternative_stream', result: stream ? 'success' : 'rejected', code: stream ? 'FLAC_STREAM_VERIFIED' : 'FLAC_STREAM_NOT_VERIFIED' });
        if (stream) return stream;
      } catch (error) { attempts.push({ source: candidateSource, stage: 'alternative_stream', result: 'error', code: safeError(error) }); }
    }
    throw new AppError(502, 'All FLAC sources failed to provide a verified stream', true, 'FLAC_STREAM_UNAVAILABLE', { stage: 'stream_resolution', attempts });
  }

  private async searchSources(query: string, quality: Quality, skipSource?: Source, diagnostics: Array<Record<string, unknown>> = []): Promise<QobuzTrack[]> {
    const sources: Array<{ source: Source; search: () => Promise<QobuzTrack[]> }> = [
      { source: 'qobuzdl', search: () => this.qobuzDl.search(query, 'LOSSLESS', 'auto') },
      { source: 'instable', search: () => this.instable.search(query, 'LOSSLESS', 'auto') },
      { source: 'arcod', search: () => this.arcodSearch(query) },
      { source: 'qobuzmirror', search: () => this.qobuzSearch(query) },
      { source: 'audius', search: () => this.audiusSearch(query) },
      { source: 'archive', search: () => this.archiveSearch(query) },
      { source: 'jamendo', search: () => this.jamendoSearch(query) },
    ];
    const results = await Promise.all(sources.filter(item => item.source !== skipSource).map(async item => {
      try {
        const tracks = await withTimeout(item.search(), FAST_TIMEOUT_MS);
        diagnostics.push({ source: item.source, stage: 'search', result: tracks.length ? 'success' : 'empty', count: tracks.length, code: tracks.length ? 'SEARCH_OK' : 'NO_RESULTS' });
        console.warn(JSON.stringify({ level: 'info', msg: 'FLAC source search', source: item.source, count: tracks.length }));
        return tracks;
      } catch (error) {
        diagnostics.push({ source: item.source, stage: 'search', result: 'error', code: safeError(error) });
        console.warn(JSON.stringify({ level: 'warn', msg: 'FLAC source search failed', source: item.source, error: safeError(error) }));
        return [];
      }
    }));
    return results.flat().filter(track => track.format?.toLowerCase() === 'flac');
  }

  private async arcodSearch(query: string): Promise<QobuzTrack[]> {
    const body = await this.json('https://arcod.xyz/api/search', { q: query, limit: '10' });
    const data = obj(body) && obj(body.data) ? body.data : undefined;
    const items = data && obj(data.tracks) && Array.isArray(data.tracks.items) ? data.tracks.items : [];
    return items.filter(obj).map(row => {
      const album = obj(row.album) ? row.album : {}, performer = obj(row.performer) ? row.performer : {}, image = obj(album.image) ? album.image : {};
      const depth = Number(row.maximum_bit_depth);
      return make('arcod', row.id, row.title, performer.name, album.title, row.duration, image.large, depth > 0 ? 'flac' : undefined);
    }).filter((track): track is QobuzTrack => !!track);
  }

  private async qobuzSearch(query: string): Promise<QobuzTrack[]> {
    const base = this.config.qobuzMirrorBaseUrl ?? 'https://soundfean-musics.onrender.com/a';
    const searchUrl = new URL('search', base.endsWith('/') ? base : base + '/').toString();
    const body = await this.json(searchUrl, { q: query, quality: 'LOSSLESS' });
    const items = obj(body) && Array.isArray(body.tracks) ? body.tracks : [];
    return items.filter(obj).map(row => make('qobuzmirror', row.id, row.title, row.artist, row.album, row.duration, row.artworkURL, typeof row.format === 'string' && row.format.toLowerCase() === 'flac' ? 'flac' : undefined)).filter((track): track is QobuzTrack => !!track);
  }

  private async audiusSearch(query: string): Promise<QobuzTrack[]> {
    const url = new URL('https://discoveryprovider.audius.co/v1/tracks/search');
    url.searchParams.set('query', query);
    url.searchParams.set('app_name', 'LosslessExtension');
    const body = await this.jsonUrl(url.toString());
    const items = obj(body) && Array.isArray(body.data) ? body.data : [];
    return items.filter(obj).filter(row =>
      row.is_original_available === true &&
      row.is_downloadable === true &&
      typeof row.orig_filename === 'string' &&
      /\.flac$/i.test(row.orig_filename)
    ).map(row => {
      const user = obj(row.user) ? row.user : {};
      const artwork = obj(row.artwork) ? row.artwork : {};
      const image = typeof artwork['480x480'] === 'string' ? artwork['480x480'] :
        typeof artwork['150x150'] === 'string' ? artwork['150x150'] : undefined;
      return make('audius', row.id, row.title,
        typeof user.name === 'string' ? user.name : typeof user.handle === 'string' ? user.handle : undefined,
        undefined, row.duration, image, 'flac');
    }).filter((track): track is QobuzTrack => !!track);
  }

  private async archiveSearch(query: string): Promise<QobuzTrack[]> {
    const url = new URL('https://archive.org/advancedsearch.php');
    url.searchParams.set('q', `(${query}) AND mediatype:audio`);
    for (const field of ['identifier', 'title', 'creator']) url.searchParams.append('fl[]', field);
    url.searchParams.set('rows', '8'); url.searchParams.set('page', '1'); url.searchParams.set('output', 'json');
    const body = await this.jsonUrl(url.toString());
    const response = obj(body) && obj(body.response) ? body.response : undefined;
    const docs = response && Array.isArray(response.docs) ? response.docs : [];
    const rows = await Promise.all(docs.filter(obj).slice(0, 6).map(async doc => {
      if (typeof doc.identifier !== 'string') return null;
      try {
        const metadata = await this.jsonUrl(`https://archive.org/metadata/${encodeURIComponent(doc.identifier)}`);
        const files = obj(metadata) && Array.isArray(metadata.files) ? metadata.files : [];
        const file = files.filter(obj).find(item => (typeof item.name === 'string' && item.name.toLowerCase().endsWith('.flac')) || (typeof item.format === 'string' && item.format.toLowerCase() === 'flac'));
        if (!file || typeof file.name !== 'string') return null;
        const id = `${encodeURIComponent(doc.identifier)}~${encodeURIComponent(file.name)}`;
        return make('archive', id, doc.title, Array.isArray(doc.creator) ? doc.creator.join(', ') : doc.creator, undefined, undefined, undefined, 'flac');
      } catch { return null; }
    }));
    return rows.filter((track): track is QobuzTrack => !!track);
  }

  private async jamendoSearch(query: string): Promise<QobuzTrack[]> {
    if (!this.config.jamendoClientId) return [];
    const url = new URL('https://api.jamendo.com/v3.0/tracks/');
    url.searchParams.set('client_id', this.config.jamendoClientId); url.searchParams.set('format', 'json'); url.searchParams.set('limit', '10');
    url.searchParams.set('namesearch', query); url.searchParams.set('audioformat', 'flac'); url.searchParams.set('audiodlformat', 'flac');
    const body = await this.jsonUrl(url.toString());
    const items = obj(body) && Array.isArray(body.results) ? body.results : [];
    return items.filter(obj).filter(row => row.audiodownload_allowed === true)
      .map(row => make('jamendo', row.id, row.name, row.artist_name, row.album_name, row.duration, row.image, 'flac'))
      .filter((track): track is QobuzTrack => !!track);
  }

  private async resolve(source: Source, id: string, quality: Quality): Promise<QobuzStream | null> {
    if (source === 'qobuzdl') {
      const stream = await this.qobuzDl.getStream(id, 'LOSSLESS', 'auto');
      return stream ? this.verifiedFlac(stream.url) : null;
    }
    if (source === 'instable') {
      const stream = await this.instable.getStream(id, 'LOSSLESS', 'auto');
      return stream ? this.verifiedFlac(stream.url) : null;
    }
    if (source === 'audius') {
      const url = new URL(`https://discoveryprovider.audius.co/v1/tracks/${encodeURIComponent(id)}/download`);
      url.searchParams.set('app_name', 'LosslessExtension');
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(FAST_TIMEOUT_MS) });
      const location = response.headers.get('location');
      if (location && [301, 302, 303, 307, 308].includes(response.status)) {
        return this.verifiedFlac(new URL(location, url).toString());
      }
      if (!response.ok) throw new Error(`AUDIUS_HTTP_${response.status}`);
      if (response.url !== url.toString()) return this.verifiedFlac(response.url);
      await response.body?.cancel();
      return null;
    }
    if (source === 'archive') {
      const split = id.indexOf('~');
      if (split < 1) return null;
      const identifier = decodeURIComponent(id.slice(0, split)), filename = decodeURIComponent(id.slice(split + 1));
      const path = filename.split('/').map(encodeURIComponent).join('/');
      return this.verifiedFlac(`https://archive.org/download/${encodeURIComponent(identifier)}/${path}`);
    }
    if (source === 'jamendo') {
      if (!this.config.jamendoClientId || !/^\d+$/.test(id)) return null;
      const url = new URL('https://api.jamendo.com/v3.0/tracks/file/');
      url.searchParams.set('client_id', this.config.jamendoClientId); url.searchParams.set('id', id);
      url.searchParams.set('audioformat', 'flac'); url.searchParams.set('audiodlformat', 'flac'); url.searchParams.set('action', 'stream');
      const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(FAST_TIMEOUT_MS) });
      const location = response.headers.get('location');
      if (![301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        throw new Error(`JAMENDO_HTTP_${response.status}`);
      }
      if (!location) throw new Error('JAMENDO_NO_STREAM_REDIRECT');
      const target = new URL(location, url);
      if (target.protocol !== 'https:') throw new Error('JAMENDO_INVALID_REDIRECT');
      return this.verifiedFlac(target.toString());
    }
    const mirrorBase = this.config.qobuzMirrorBaseUrl ?? 'https://soundfean-musics.onrender.com/a';
    const path = source === 'arcod' ? `https://arcod.xyz/api/player/stream/${encodeURIComponent(id)}` : new URL(`stream/${encodeURIComponent(id)}`, mirrorBase.endsWith('/') ? mirrorBase : mirrorBase + '/').toString();
    // Arcod expects Qobuz quality IDs, not the extension's "LOSSLESS" label.
    // Try lossless tiers from highest to CD quality and verify every URL.
    const qualityIds = source === 'arcod'
      ? quality === 'LOSSLESS' ? ['27', '7', '6'] : quality === 'HIGH' ? ['7', '6'] : ['5']
      : [quality];
    let lastError: unknown;
    for (const qualityId of qualityIds) {
      try {
        const body = await this.json(path, { quality: qualityId });
        if (!obj(body) || typeof body.url !== 'string' || body.encrypted === true ||
            (typeof body.format === 'string' && body.format.toLowerCase() !== 'flac')) continue;
        const stream = await this.verifiedFlac(body.url);
        if (stream) return stream;
      } catch (error) {
        lastError = error;
      }
    }
    if (lastError) throw lastError;
    return null;
  }

  private async verifiedFlac(url: string): Promise<QobuzStream | null> {
    const finalUrl = await this.probeFlacUrl(url);
    return finalUrl ? { url: finalUrl, format: 'flac', quality: 'LOSSLESS', manifest: 'none', encrypted: false } : null;
  }

  private async probeFlacUrl(url: string): Promise<string | null> {
    try {
      const response = await fetch(url, { headers: { Range: 'bytes=0-3' }, redirect: 'follow', signal: AbortSignal.timeout(FAST_TIMEOUT_MS) });
      if (!response.ok) { await response.body?.cancel(); throw new Error(`FLAC_PROBE_HTTP_${response.status}`); }
      const reader = response.body?.getReader();
      if (!reader) throw new Error('FLAC_PROBE_NO_BODY');
      const chunks: number[] = [];
      while (chunks.length < 4) {
        const part = await reader.read();
        if (part.done || !part.value) break;
        for (const byte of part.value) { chunks.push(byte); if (chunks.length === 4) break; }
      }
      await reader.cancel().catch(() => undefined);
      if (chunks.length < 4) throw new Error('FLAC_PROBE_SHORT_READ');
      if (!FLAC_SIGNATURE.every((byte, index) => chunks[index] === byte)) throw new Error('FLAC_PROBE_NOT_FLAC');
      if (!/^https:\/\//i.test(response.url)) throw new Error('FLAC_PROBE_INVALID_FINAL_URL');
      return response.url;
    } catch (error) {
      if (error instanceof Error && /^FLAC_PROBE_|^JAMENDO_/.test(error.message)) throw error;
      if (error instanceof Error && /timeout|abort/i.test(error.message)) throw new Error('FLAC_PROBE_TIMEOUT');
      throw new Error('FLAC_PROBE_NETWORK_ERROR');
    }
  }

  private async json(url: string, params: Record<string, string>): Promise<unknown> {
    const target = new URL(url);
    for (const [key, value] of Object.entries(params)) target.searchParams.set(key, value);
    return this.jsonUrl(target.toString());
  }

  private async jsonUrl(url: string): Promise<unknown> {
    const response = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'Lossless-Extension/1.0' }, signal: AbortSignal.timeout(FAST_TIMEOUT_MS) });
    if (!response.ok) throw new Error(`Upstream HTTP ${response.status}`);
    return response.json();
  }
}

function make(source: Source, id: unknown, title: unknown, artist: unknown, album: unknown, duration: unknown, artwork: unknown, format?: string): QobuzTrack | null {
  if ((typeof id !== 'string' && typeof id !== 'number') || typeof title !== 'string' || !title.trim()) return null;
  const raw = String(id);
  if (!/^[A-Za-z0-9_~%.-]+$/.test(raw)) return null;
  const value = Number(duration);
  return { upstreamId: source + ':' + raw, title: title.trim(), artist: typeof artist === 'string' ? artist : undefined, album: typeof album === 'string' ? album : undefined, duration: Number.isFinite(value) && value > 0 ? value : undefined, artworkURL: typeof artwork === 'string' && /^https:\/\//i.test(artwork) ? artwork : undefined, format, audioQuality: format === 'flac' ? 'LOSSLESS' : undefined };
}
function same(a: QobuzTrack, b: QobuzTrack): boolean {
  const normalize = (value: string | undefined) => String(value ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const at = normalize(a.title), bt = normalize(b.title), aa = normalize(a.artist), ba = normalize(b.artist);
  return !!at && at === bt && !!aa && !!ba && (aa.includes(ba) || ba.includes(aa)) && (!a.duration || !b.duration || Math.abs(a.duration - b.duration) <= 8);
}
function obj(value: unknown): value is Obj { return typeof value === 'object' && value !== null; }
function safeError(error: unknown): string {
  if (!(error instanceof Error)) return 'UNKNOWN_ERROR';
  const message = error.message || '';
  // Keep provider-specific, deliberately sanitized diagnostic codes.
  if (/^(?:FLAC_|JAMENDO_|QOBUZDL_|INSTABLE_|AUDIUS_)[A-Z0-9_]+$/.test(message)) return message;
  const status = /HTTP[_ ](\d{3})/.exec(message)?.[1] ??
    (typeof (error as Error & { status?: unknown }).status === 'number'
      ? String((error as Error & { status: number }).status) : undefined);
  if (status) return 'UPSTREAM_HTTP_' + status;
  if (/timeout|timed out|abort/i.test(message) || error.name === 'AbortError') return 'UPSTREAM_TIMEOUT';
  if (error.name === 'TypeError') return 'UPSTREAM_NETWORK_ERROR';
  return error.name || 'UNKNOWN_ERROR';
}
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> { return new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('source timeout')), ms); promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); }); }); }
