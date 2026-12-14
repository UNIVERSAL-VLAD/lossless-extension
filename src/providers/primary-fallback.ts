import type { Config } from '../config.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';
import { JooxProvider } from './joox.js';
import { MuzoProvider } from './muzo.js';
import { KuwoProvider } from './kuwo.js';
import { KugouProvider } from './kugou.js';

export type TrackPayload = {
  source: 'muzo' | 'kuwo' | 'kugou' | 'netease' | 'joox';
  id: string;
  title: string;
  artist?: string;
  duration?: number;
  isrc?: string;
};

/**
 * Root provider order: Muzo -> Kuwo -> Kugou -> NetEase -> JOOX.
 * ArcoD and Monochrome remain available on their isolated letter routes,
 * but are intentionally excluded from the unprefixed addon until their
 * upstream issues are resolved.
 */
export class PrimaryFallbackProvider extends MonochromeProvider implements QobuzProvider {
  private readonly netease: NeteaseProvider;
  private readonly joox: JooxProvider;
  private readonly muzo: MuzoProvider;
  private readonly kuwo: KuwoProvider;
  private readonly kugou: KugouProvider;

  constructor(config: Config) {
    super(config);
    this.netease = new NeteaseProvider(config);
    this.joox = new JooxProvider();
    this.muzo = new MuzoProvider(config.muzoApiKey);
    this.kuwo = new KuwoProvider();
    this.kugou = new KugouProvider();
  }

  async search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    // Muzo is first so its YouTube Music index is not hidden by unrelated
    // results from another provider. Only fall back when it has no usable songs.
    try {
      const tracks = await this.muzo.search(query, quality, atmos);
      if (tracks.length) return tracks.map(track => this.wrapTrack(track, 'muzo'));
    } catch { /* Continue to Kuwo. */ }

    try {
      const tracks = await this.kuwo.search(query, quality, atmos);
      if (tracks.length) return tracks.map(track => this.wrapTrack(track, 'kuwo'));
    } catch { /* Continue to Kugou. */ }

    try {
      const tracks = await this.kugou.search(query, quality, atmos);
      if (tracks.length) return tracks.map(track => this.wrapTrack(track, 'kugou'));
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

    // Resolve the stream only from the provider that supplied the result.
    // Keeping the source stable is essential because the audio proxy must
    // use the matching provider credentials and upstream track ID.
    try {
      if (payload.source === 'muzo') return await this.muzo.getStream(payload.id, quality, atmos);
      if (payload.source === 'kuwo') return await this.kuwo.getStream(payload.id, quality, atmos);
      if (payload.source === 'kugou') return await this.kugou.getStream(payload.id, quality, atmos);
      if (payload.source === 'netease') return await this.netease.getStream(payload.id, quality, atmos);
      return await this.joox.getStream(payload.id, quality, atmos);
    } catch {
      return null;
    }
  }

  isMuzoTrack(trackId: string): boolean {
    return this.decodeTrack(trackId)?.source === 'muzo';
  }

  isKuwoTrack(trackId: string): boolean {
    return this.decodeTrack(trackId)?.source === 'kuwo';
  }

  isKugouTrack(trackId: string): boolean {
    return this.decodeTrack(trackId)?.source === 'kugou';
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
      if ((parsed.source !== 'muzo' && parsed.source !== 'kuwo' && parsed.source !== 'kugou' && parsed.source !== 'netease' && parsed.source !== 'joox') ||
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
