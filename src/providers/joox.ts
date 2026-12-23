import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';

const API_URL = 'https://music-api.gdstudio.xyz/api.php';
const SITE_URL = 'https://music.gdstudio.xyz/';
const TIMEOUT_MS = 8000;
const ARTWORK_GRACE_MS = 150;
const FLAC_SIGNATURE = [0x66, 0x4c, 0x61, 0x43];
const artworkCache = new Map<string, string>();

type Row = Record<string, unknown>;

export class JooxProvider implements QobuzProvider {
  async search(query: string, _quality: Quality, _atmos: string, artworkUntil?: Promise<unknown>): Promise<QobuzTrack[]> {
    const body = await this.request({
      types: 'search',
      source: 'joox',
      name: query,
      count: '10',
      pages: '1',
    });
    if (!Array.isArray(body)) throw new Error('JOOX_SEARCH_INVALID_RESPONSE');

    const seen = new Set<string>();
    const rows = body.filter(isRecord);
    const tracks = rows.flatMap((row): QobuzTrack[] => {
      // GDStudio documents id as the track ID; url_id is deprecated.
      const id = stringValue(row.id);
      const title = stringValue(row.name) ?? stringValue(row.title);
      if (!id || !title || seen.has(id)) return [];
      seen.add(id);
      const artists = artistNames(row.artist);
      const durationValue = Number(row.play_duration ?? row.duration);
      return [{
        upstreamId: 'joox:' + id,
        title,
        artist: artists || undefined,
        album: stringValue(row.album),
        duration: Number.isFinite(durationValue) && durationValue > 0 ? durationValue : undefined,
      }];
    });

    // GDStudio returns pic_id, not a ready-to-use artwork URL.
    // Resolve the cover separately, but cap the number of lookups to respect its rate limit.
    const abandon = new AbortController();
    const artwork = Promise.all(tracks.map(async (track, index) => {
      const row = rows.find(item => stringValue(item.id) === track.upstreamId.slice(5));
      const picId = row && stringValue(row.pic_id);
      if (!picId || index >= 10) return;
      try {
        const image = await this.request({
          types: 'pic',
          source: 'joox',
          id: picId,
          size: '500',
        }, abandon.signal);
        const artworkURL = isRecord(image) ? stringValue(image.url) : undefined;
        if (artworkURL && isSafeImageUrl(artworkURL) && !abandon.signal.aborted) track.artworkURL = artworkURL;
      } catch {
        // Missing artwork must not prevent search results from being returned.
      }
    }));
    // Covers are decoration. The combined search passes the moment the other
    // catalogs are done, and playback must not wait for pictures beyond that.
    if (artworkUntil) {
      await Promise.race([artwork, Promise.all([artworkUntil, new Promise(resolve => setTimeout(resolve, ARTWORK_GRACE_MS))])]);
      abandon.abort();
    } else await artwork;

    return rankTracks(tracks, query);
  }

  async getStream(trackId: string, _quality: Quality, _atmos: string): Promise<QobuzStream | null> {
    if (!trackId.startsWith('joox:')) return null;
    const id = trackId.slice(5);
    if (!id || id.length > 512) return null;

    // Some tracks fail on the 24-bit endpoint or the returned CDN URL.
    // Retry at 16-bit lossless; provider errors must not escape as Worker HTTP 500.
    for (const br of ['999', '740']) {
      try {
        const body = await this.request({ types: 'url', source: 'joox', id, br });
        const audioUrl = isRecord(body) ? stringValue(body.url) : undefined;
        if (!audioUrl) continue;

        let parsed: URL;
        try { parsed = new URL(audioUrl); } catch { continue; }
        if (parsed.protocol !== 'https:' || !isJooxHost(parsed.hostname)) continue;

        const response = await fetch(parsed, {
          headers: { Range: 'bytes=0-3', accept: 'audio/*, application/octet-stream;q=0.9, */*;q=0.1' },
          redirect: 'follow',
          signal: AbortSignal.timeout(TIMEOUT_MS),
        });
        if (!response.ok && response.status !== 206) {
          await response.body?.cancel();
          continue;
        }
        const reader = response.body?.getReader();
        if (!reader) continue;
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
        if (bytes.length !== 4 || !FLAC_SIGNATURE.every((byte, index) => bytes[index] === byte)) continue;

        const finalUrl = response.url || parsed.toString();
        if (!isJooxHost(new URL(finalUrl).hostname)) continue;
        return {
          url: finalUrl,
          format: 'flac',
          codec: 'flac',
          container: 'flac',
          quality: 'LOSSLESS',
          manifest: 'none',
          encrypted: false,
        };
      } catch {
        // Retry the next lossless tier; a single upstream failure is not fatal.
      }
    }
    return null;
  }

  private async request(params: Record<string, string>, abandoned?: AbortSignal): Promise<unknown> {
    const url = new URL(API_URL);
    for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
    const response = await fetch(url, {
      headers: {
        accept: 'application/json, text/javascript, */*;q=0.9',
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
        origin: SITE_URL.slice(0, -1),
        referer: SITE_URL,
        'x-requested-with': 'XMLHttpRequest',
      },
      signal: abandoned ? AbortSignal.any([abandoned, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) throw new Error('JOOX_API_HTTP_' + response.status);
    try {
      return await response.json();
    } catch {
      throw new Error('JOOX_API_INVALID_JSON');
    }
  }
}

function artistNames(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const names = value.map(item => {
      if (typeof item === 'string') return item.trim();
      if (isRecord(item)) return stringValue(item.name);
      return undefined;
    }).filter((item): item is string => !!item);
    return names.length ? names.join(', ') : undefined;
  }
  if (isRecord(value)) return stringValue(value.name);
  return stringValue(value);
}
function isJooxHost(host: string): boolean {
  return host === 'joox.com' || host.endsWith('.joox.com');
}
function isSafeImageUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && (url.hostname.endsWith('.joox.com') || url.hostname === 'joox.com' || url.hostname.endsWith('.gdstudio.xyz'));
  } catch {
    return false;
  }
}
function isRecord(value: unknown): value is Row {
  return typeof value === 'object' && value !== null;
}
function stringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() :
    typeof value === 'number' && Number.isFinite(value) ? String(value) : undefined;
}

function rankTracks(tracks: QobuzTrack[], query: string): QobuzTrack[] {
  const normalize = (value: string) => value.toLocaleLowerCase().normalize('NFD')
    .replace(/\p{M}/gu, '').replace(/[^a-z0-9]+/g, ' ').trim();
  const normalizedQuery = normalize(query);
  const terms = normalizedQuery.split(/\s+/).filter(term => term.length > 1);
  const score = (track: QobuzTrack) => {
    const title = normalize(track.title);
    const artist = normalize(track.artist ?? '');
    const titleTokens = new Set(title.split(' '));
    const artistTokens = new Set(artist.split(' '));
    let value = 0;
    if (title === normalizedQuery) value += 1000;
    else if (title.startsWith(normalizedQuery)) value += 700;
    else if (title.includes(normalizedQuery)) value += 500;
    for (const term of terms) {
      if (titleTokens.has(term)) value += 40;
      else if (artistTokens.has(term)) value += 100;
      else value -= 150;
    }
    if (/\b(karaoke|cover|tribute|workout|the hit crew|made famous)\b/.test(artist + ' ' + title))
      value -= 120;
    if (/\b(explicit|clean|radio edit|remix|instrumental|slowed|sped up)\b/.test(title))
      value -= 15;
    return value;
  };
  return tracks.map((track, index) => ({ track, index, score: score(track) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(item => item.track);
}
