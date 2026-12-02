import type { Config } from '../config.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { UpstreamError } from './http.js';

type RecordValue = Record<string, unknown>;

export class InstableProvider implements QobuzProvider {
  constructor(private readonly config: Config) {}

  async search(query: string, _quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const body = await this.request('/api/search', { q: query });
    const data = isRecord(body) && isRecord(body.data) ? body.data : undefined;
    const items = data && isRecord(data.tracks) && Array.isArray(data.tracks.items) ? data.tracks.items : [];
    return items.filter(isRecord).map(toTrack).filter((track): track is QobuzTrack => track !== null);
  }

  async getStream(trackId: string, quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    const body = await this.request(`/api/player/stream/${encodeURIComponent(trackId)}`, { quality: qualityId(quality) });
    if (!isRecord(body) || typeof body.url !== 'string' || !/^https:\/\//i.test(body.url)) return null;
    return { url: body.url, format: mimeFormat(body.mimeType), quality: typeof body.quality === 'number' ? String(body.quality) : quality, manifest: 'none', encrypted: false };
  }

  private async request(path: string, params: Record<string, string>): Promise<unknown> {
    const base = this.config.instableBaseUrl ?? 'https://instable.arcod.xyz';
    const url = new URL(path.replace(/^\/+/, ''), base.endsWith('/') ? base : `${base}/`);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.requestTimeoutMs);
    try {
      const response = await fetch(url, { headers: { accept: 'application/json', 'accept-language': 'en-US,en;q=0.9', 'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131 Safari/537.36', referer: `${base.replace(/\/$/, '')}/`, origin: base.replace(/\/$/, '') }, signal: controller.signal });
      let body: unknown;
      try { body = await response.json(); } catch { throw new UpstreamError(502, 'INSTABLE_INVALID_JSON'); }
      if (!response.ok) throw new UpstreamError(response.status >= 500 ? 502 : response.status, `INSTABLE_HTTP_${response.status}`);
      if (isRecord(body) && body.success === false) throw new UpstreamError(502, 'INSTABLE_UPSTREAM_REJECTED');
      return body;
    } catch (error) {
      if (error instanceof UpstreamError) throw error;
      if (error instanceof Error && (/timeout|abort/i.test(error.message) || error.name === 'AbortError')) throw new UpstreamError(504, 'INSTABLE_TIMEOUT');
      if (error instanceof Error && error.name === 'TypeError') throw new UpstreamError(502, 'INSTABLE_NETWORK_ERROR');
      throw new UpstreamError(502, 'INSTABLE_REQUEST_ERROR');
    } finally { clearTimeout(timeout); }
  }
}

function toTrack(raw: RecordValue): QobuzTrack | null {
  const id = raw.id, title = raw.title;
  if ((typeof id !== 'number' && typeof id !== 'string') || typeof title !== 'string' || !title.trim()) return null;
  const performer = isRecord(raw.performer) ? raw.performer : undefined, album = isRecord(raw.album) ? raw.album : undefined, image = album && isRecord(album.image) ? album.image : undefined;
  const depth = typeof raw.maximum_bit_depth === 'number' ? raw.maximum_bit_depth : undefined;
  return { upstreamId: String(id), title: title.trim(), artist: performer && typeof performer.name === 'string' ? performer.name : undefined, album: album && typeof album.title === 'string' ? album.title : undefined, duration: typeof raw.duration === 'number' ? raw.duration : undefined, artworkURL: image && typeof image.large === 'string' ? image.large : undefined, format: depth ? 'flac' : undefined, audioQuality: depth ? 'LOSSLESS' : undefined };
}
function qualityId(quality: Quality): string { return quality === 'LOSSLESS' ? '27' : '5'; }
function mimeFormat(value: unknown): string | undefined { return typeof value === 'string' ? value.split('/').pop() : undefined; }
function isRecord(value: unknown): value is RecordValue { return typeof value === 'object' && value !== null; }
