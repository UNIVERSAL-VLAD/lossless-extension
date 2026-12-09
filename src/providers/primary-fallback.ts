import type { Config } from '../config.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';
import { JooxProvider } from './joox.js';
import { MuzoProvider } from './muzo.js';
import { PublicFallbackProvider } from './public-fallback.js';

export type TrackPayload = {
  source: 'arcod' | 'muzo' | 'netease' | 'joox' | 'monochrome';
  id: string;
  title: string;
  artist?: string;
  duration?: number;
  isrc?: string;
};

/** ArcoD-first provider with NetEase, JOOX, and Monochrome as ordered fallbacks. */
export class PrimaryFallbackProvider extends MonochromeProvider implements QobuzProvider {
  private readonly arcod: PublicFallbackProvider;
  private readonly netease: NeteaseProvider;
  private readonly joox: JooxProvider;
  private readonly muzo: MuzoProvider;

  constructor(config: Config) {
    super(config);
    this.arcod = new PublicFallbackProvider(config, 'arcod');
    this.netease = new NeteaseProvider(config);
    this.joox = new JooxProvider();
    this.muzo = new MuzoProvider(config.muzoApiKey);
  }

  async search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    // Prefer ArcoD. Only query the next provider when the previous catalog
    // returns no usable tracks or is unavailable.
    try {
      const tracks = await this.arcod.search(query, quality, atmos);
      if (tracks.length) return tracks.map(track => this.wrapTrack(track, 'arcod'));
    } catch { /* Try Muzo before the other fallbacks. */ }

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
    } catch { /* Continue to Monochrome. */ }

    const tracks = await super.search(query, quality, atmos);
    return tracks.map(track => this.wrapTrack(track, 'monochrome'));
  }

  async getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    const payload = this.decodeTrack(trackId);
    if (!payload) return null;
    if (payload.source === 'monochrome') return super.getStream(payload.id, quality, atmos);
    if (payload.source === 'muzo') return this.muzo.getStream(payload.id, quality, atmos);

    if (payload.source === 'joox') {
      try {
        const primary = await this.joox.getStream(payload.id, quality, atmos);
        if (primary) return primary;
      } catch { /* Continue to Monochrome. */ }
    } else if (payload.source === 'arcod') {
      try {
        const primary = await this.arcod.getStream(payload.id, quality, atmos);
        if (primary) return primary;
      } catch { /* Try the next provider for the exact same track. */ }
    } else if (payload.source === 'netease') {
      try {
        const primary = await this.netease.getStream(payload.id, quality, atmos);
        if (primary) return primary;
      } catch { /* Try JOOX, then Monochrome. */ }
    }

    const query = [payload.title, payload.artist].filter(Boolean).join(' ');
    if (!query) return null;

    if (payload.source === 'arcod') {
      try {
        const candidates = await this.muzo.search(query, quality, atmos);
        const match = selectMonochromeMatch(payload, candidates);
        if (match) {
          const stream = await this.muzo.getStream(match.upstreamId, quality, atmos);
          if (stream) return stream;
        }
      } catch { /* Continue to NetEase. */ }
    }

    if (payload.source === 'arcod') {
      try {
        const candidates = await this.netease.search(query, quality, atmos);
        const match = selectMonochromeMatch(payload, candidates);
        if (match) {
          const stream = await this.netease.getStream(match.upstreamId, quality, atmos);
          if (stream) return stream;
        }
      } catch { /* Continue to JOOX. */ }
    }

    if (payload.source !== 'joox') {
      try {
        const candidates = await this.joox.search(query, quality, atmos);
        const match = selectMonochromeMatch(payload, candidates);
        if (match) {
          const stream = await this.joox.getStream(match.upstreamId, quality, atmos);
          if (stream) return stream;
        }
      } catch { /* Continue to the final fallback. */ }
    }

    try {
      const candidates = await super.search(query, quality, atmos);
      const match = selectMonochromeMatch(payload, candidates);
      return match ? super.getStream(match.upstreamId, quality, atmos) : null;
    } catch { return null; }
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
      if ((parsed.source !== 'arcod' && parsed.source !== 'muzo' && parsed.source !== 'netease' && parsed.source !== 'joox' && parsed.source !== 'monochrome') ||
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
