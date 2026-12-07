import type { Config } from '../config.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';

export type TrackPayload = {
  source: 'netease' | 'monochrome';
  id: string;
  title: string;
  artist?: string;
  duration?: number;
  isrc?: string;
};

/** NetEase-first provider with Monochrome search results and stream fallback. */
export class PrimaryFallbackProvider extends MonochromeProvider implements QobuzProvider {
  private readonly netease: NeteaseProvider;

  constructor(config: Config) {
    super(config);
    this.netease = new NeteaseProvider(config);
  }

  async search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    // Search both catalogs: a non-empty NetEase response must not hide a match
    // that exists only in Monochrome (including tracks with non-Latin titles).
    const [neteaseResult, monochromeResult] = await Promise.allSettled([
      this.netease.search(query, quality, atmos),
      super.search(query, quality, atmos),
    ]);
    const neteaseTracks = neteaseResult.status === 'fulfilled'
      ? neteaseResult.value.map(track => this.wrapTrack(track, 'netease'))
      : [];
    const monochromeTracks = monochromeResult.status === 'fulfilled'
      ? monochromeResult.value.map(track => this.wrapTrack(track, 'monochrome'))
      : [];

    if (neteaseResult.status === 'rejected' && monochromeResult.status === 'rejected') {
      throw neteaseResult.reason;
    }
    return [...neteaseTracks, ...monochromeTracks];
  }

  async getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    const payload = this.decodeTrack(trackId);
    if (!payload) return null;
    if (payload.source === 'monochrome') return super.getStream(payload.id, quality, atmos);

    try {
      const primary = await this.netease.getStream(payload.id, quality, atmos);
      if (primary) return primary;
    } catch { /* A missing FLAC rendition should trigger the Monochrome fallback. */ }

    const query = [payload.title, payload.artist].filter(Boolean).join(' ');
    if (!query) return null;
    try {
      const candidates = await super.search(query, quality, atmos);
      const match = selectMonochromeMatch(payload, candidates);
      return match ? super.getStream(match.upstreamId, quality, atmos) : null;
    } catch { return null; }
  }

  private wrapTrack(track: QobuzTrack, source: 'netease' | 'monochrome'): QobuzTrack {
    const payload: TrackPayload = {
      source,
      id: track.upstreamId,
      title: track.title,
      artist: track.artist,
      duration: track.duration,
      isrc: track.isrc,
    };
    return {
      ...track,
      upstreamId: 'primary1_' + Buffer.from(JSON.stringify(payload)).toString('base64url'),
    };
  }

  private decodeTrack(value: string): TrackPayload | null {
    if (!value.startsWith('primary1_')) return null;
    try {
      const parsed = JSON.parse(Buffer.from(value.slice(9), 'base64url').toString('utf8')) as Record<string, unknown>;
      if ((parsed.source !== 'netease' && parsed.source !== 'monochrome') ||
          typeof parsed.id !== 'string' || !parsed.id ||
          typeof parsed.title !== 'string' || !parsed.title ||
          (parsed.artist !== undefined && typeof parsed.artist !== 'string') ||
          (parsed.duration !== undefined && (typeof parsed.duration !== 'number' || !Number.isFinite(parsed.duration))) ||
          (parsed.isrc !== undefined && typeof parsed.isrc !== 'string')) return null;
      if (parsed.source === 'netease' && !/^\d+$/.test(parsed.id)) return null;
      return parsed as TrackPayload;
    } catch { return null; }
  }
}

export function selectMonochromeMatch(wanted: TrackPayload, candidates: QobuzTrack[]): QobuzTrack | null {
  const wantedIsrc = normalizeIsrc(wanted.isrc);
  const wantedTitle = normalizeTrackText(wanted.title);
  const wantedArtists = artistTokens(wanted.artist);
  const wantedDuration = wanted.duration;

  const scored = candidates.flatMap(candidate => {
    const candidateIsrc = normalizeIsrc(candidate.isrc);
    if (wantedIsrc && candidateIsrc) {
      return wantedIsrc === candidateIsrc ? [{ candidate, score: 1000 }] : [];
    }

    const candidateTitle = normalizeTrackText(candidate.title);
    const candidateArtists = artistTokens(candidate.artist);
    const artistMatch = wantedArtists.length > 0 &&
      wantedArtists.some(artist => candidateArtists.includes(artist));
    const titleMatch = wantedTitle.length > 0 && candidateTitle === wantedTitle;
    const durationDifference = wantedDuration !== undefined && candidate.duration !== undefined
      ? Math.abs(wantedDuration - candidate.duration)
      : undefined;
    const durationMatches = durationDifference !== undefined &&
      durationDifference <= Math.max(4, Math.round(wantedDuration! * 0.03));

    // Exact title + matching artist is preferred. A translated/romanized title
    // is accepted only with the same artist and a very close duration.
    if (titleMatch && (!wantedArtists.length || artistMatch) &&
        (durationDifference === undefined || durationMatches)) {
      return [{ candidate, score: 500 - (durationDifference ?? 0) }];
    }
    if (!titleMatch && artistMatch && durationMatches) {
      return [{ candidate, score: 300 - (durationDifference ?? 0) }];
    }
    return [];
  });

  scored.sort((a, b) => b.score - a.score);
  return scored[0]?.candidate ?? null;
}

function artistTokens(value?: string): string[] {
  if (!value) return [];
  return value.split(/[,;、/&+]\s*/u)
    .map(part => normalizeTrackText(part))
    .filter(Boolean);
}

function normalizeIsrc(value?: string): string {
  return (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function normalizeTrackText(value: string): string {
  return value.normalize('NFKC').toLowerCase().normalize('NFD')
    .replace(/(?<=\p{Script=Latin})\p{M}/gu, '')
    .normalize('NFC')
    .replace(/[^\p{L}\p{N}]/gu, '');
}
