import type { Config } from '../config.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';
import { JooxProvider } from './joox.js';
import { MuzoProvider } from './muzo.js';

export type TrackPayload = {
  source: 'muzo' | 'netease' | 'joox';
  id: string;
  title: string;
  artist?: string;
  duration?: number;
  isrc?: string;
};

/**
 * Temporary root provider order: Muzo -> NetEase -> JOOX.
 * ArcoD and Monochrome remain available on their isolated letter routes,
 * but are intentionally excluded from the unprefixed addon until their
 * upstream issues are resolved.
 */
export class PrimaryFallbackProvider extends MonochromeProvider implements QobuzProvider {
  private readonly netease: NeteaseProvider;
  private readonly joox: JooxProvider;
  private readonly muzo: MuzoProvider;

  constructor(config: Config) {
    super(config);
    this.netease = new NeteaseProvider(config);
    this.joox = new JooxProvider();
    this.muzo = new MuzoProvider(config.muzoApiKey);
  }

  async search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    // Muzo is first so its YouTube Music index is not hidden by unrelated
    // results from another provider. Only fall back when it has no usable songs.
    try {
      const tracks = await this.muzo.search(query, quality, atmos);
      if (tracks.length) return tracks.map(track => this.wrapTrack(track, 'muzo'));
    } catch { /* Continue to NetEase. */ }

    try {
      const tracks = await this.netease.search(query, quality, atmos);
      if (tracks.length) return tracks.map(track => this.wrapTrack(track, 'netease'));
    } catch { /* Continue to JOOX. */ }

    try {
      const tracks = await this.joox.search(query, quality, atmos);
      if (tracks.length) return tracks.map(track => this.wrapTrack(track, 'joox'));
    } catch { /* All currently enabled root providers failed. */ }

    return [];
  }

  async getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    const payload = this.decodeTrack(trackId);
    if (!payload) return null;

    // First try the exact provider that supplied the search result.
    try {
      const exact = payload.source === 'muzo'
        ? await this.muzo.getStream(payload.id, quality, atmos)
        : payload.source === 'netease'
          ? await this.netease.getStream(payload.id, quality, atmos)
          : await this.joox.getStream(payload.id, quality, atmos);
      if (exact) return exact;
    } catch { /* Try an exact-metadata match from the next enabled provider. */ }

    const query = [payload.title, payload.artist].filter(Boolean).join(' ');
    if (!query) return null;

    const fallbacks: Array<{ source: 'netease' | 'joox'; provider: NeteaseProvider | JooxProvider }> =
      payload.source === 'muzo'
        ? [{ source: 'netease', provider: this.netease }, { source: 'joox', provider: this.joox }]
        : payload.source === 'netease'
          ? [{ source: 'joox', provider: this.joox }]
          : [];

    for (const fallback of fallbacks) {
      try {
        const candidates = await fallback.provider.search(query, quality, atmos);
        const match = selectMonochromeMatch(payload, candidates);
        if (!match) continue;
        const stream = await fallback.provider.getStream(match.upstreamId, quality, atmos);
        if (stream) return stream;
      } catch { /* Continue to the next enabled provider. */ }
    }

    return null;
  }

  isMuzoTrack(trackId: string): boolean {
    return this.decodeTrack(trackId)?.source === 'muzo';
  }

  async fetchMuzoAudio(trackId: string, request: Request): Promise<Response> {
    const payload = this.decodeTrack(trackId);
    if (!payload || payload.source !== 'muzo') return new Response('Not found', { status: 404 });
    return this.muzo.fetchAudio(payload.id, request);
  }

  private wrapTrack(track: QobuzTrack, source: TrackPayload['source']): QobuzTrack {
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
      if ((parsed.source !== 'muzo' && parsed.source !== 'netease' && parsed.source !== 'joox') ||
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
  return value.split(/[,;、/&+]\\s*/u)
    .map(part => normalizeTrackText(part))
    .filter(Boolean);
}

function normalizeIsrc(value?: string): string {
  return (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

export function normalizeTrackText(value: string): string {
  return value.normalize('NFKC').toLowerCase().normalize('NFD')
    .replace(/(?<=\\p{Script=Latin})\\p{M}/gu, '')
    .normalize('NFC')
    .replace(/[^\\p{L}\\p{N}]/gu, '');
}
