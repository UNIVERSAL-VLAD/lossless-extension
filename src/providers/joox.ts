import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';

const API_URL = 'https://music-api.gdstudio.xyz/api.php';
const TIMEOUT_MS = 6000;
const FLAC_SIGNATURE = [0x66, 0x4c, 0x61, 0x43];

type Row = Record<string, unknown>;

export class JooxProvider implements QobuzProvider {
  async search(query: string, _quality: Quality, _atmos: string): Promise<QobuzTrack[]> {
    const body = await this.request({
      types: 'search',
      source: 'joox',
      name: query,
      count: '20',
      pages: '1',
    });
    if (!Array.isArray(body)) throw new Error('JOOX_SEARCH_INVALID_RESPONSE');

    const seen = new Set<string>();
    return body.filter(isRecord).flatMap((row): QobuzTrack[] => {
      const id = stringValue(row.id) ?? stringValue(row.url_id);
      const title = stringValue(row.name) ?? stringValue(row.title);
      if (!id || !title || seen.has(id)) return [];
      seen.add(id);
      const artists = Array.isArray(row.artist)
        ? row.artist.filter((item): item is string => typeof item === 'string' && !!item.trim()).join(', ')
        : stringValue(row.artist);
      const durationValue = Number(row.duration);
      return [{
        upstreamId: 'joox:' + id,
        title,
        artist: artists || undefined,
        album: stringValue(row.album),
        duration: Number.isFinite(durationValue) && durationValue > 0 ? durationValue : undefined,
        format: 'flac',
        audioQuality: 'LOSSLESS',
      }];
    });
  }

  async getStream(trackId: string, _quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    if (!trackId.startsWith('joox:')) return null;
    const id = trackId.slice(5);
    if (!id || id.length > 512) return null;

    const body = await this.request({
      types: 'url',
      source: 'joox',
      id,
      br: '999',
    });
    const audioUrl = isRecord(body) ? stringValue(body.url) : undefined;
    if (!audioUrl) return null;

    const parsed = new URL(audioUrl);
    if (parsed.protocol !== 'https:' || !isJooxHost(parsed.hostname)) return null;

    const response = await fetch(parsed, {
      headers: { Range: 'bytes=0-3', accept: 'audio/*, application/octet-stream;q=0.9, */*;q=0.1' },
      redirect: 'follow',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok && response.status !== 206) {
      await response.body?.cancel();
      return null;
    }
    const reader = response.body?.getReader();
    if (!reader) return null;
    const bytes: number[] = [];
    try {
      while (bytes.length < 4) {
        const part = await reader.read();
        if (part.done) break;
        for (const byte of part.value) {
          bytes.push(byte);
          if (bytes.length === 4) break;
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
    if (bytes.length !== 4 || !FLAC_SIGNATURE.every((byte, index) => bytes[index] === byte)) return null;

    const finalUrl = response.url || parsed.toString();
    const finalHost = new URL(finalUrl).hostname;
    if (!isJooxHost(finalHost)) return null;
    return {
      url: finalUrl,
      format: 'flac',
      codec: 'flac',
      container: 'flac',
      quality: 'LOSSLESS',
      manifest: 'none',
      encrypted: false,
    };
  }

  private async request(params: Record<string, string>): Promise<unknown> {
    const url = new URL(API_URL);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': 'Lossless-Extension/1.0' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('JOOX_API_HTTP_' + response.status);
    try {
      return await response.json();
    } catch {
      throw new Error('JOOX_API_INVALID_JSON');
    }
  }
}

function isJooxHost(host: string): boolean {
  return host === 'joox.com' || host.endsWith('.joox.com');
}
function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null;
}
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() :
    typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}
