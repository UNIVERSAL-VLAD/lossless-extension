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
  fallbacks?: Array<Omit<TrackPayload, 'fallbacks'>>;
};

type ProviderCandidate = { source: TrackPayload['source']; track: QobuzTrack };

/**
 * Root search index aggregates results from Muzo, Kuwo, Kugou, NetEase, and JOOX.
 * ArcoD and Monochrome remain available on their isolated letter routes.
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
    const results = await Promise.all([
      this.muzo.search(query, quality, atmos).then(tracks => tracks.map(track => ({ track, source: 'muzo' as const }))).catch((): ProviderCandidate[] => []),
      this.kuwo.search(query, quality, atmos).then(tracks => tracks.map(track => ({ track, source: 'kuwo' as const }))).catch((): ProviderCandidate[] => []),
      this.kugou.search(query, quality, atmos).then(tracks => tracks.map(track => ({ track, source: 'kugou' as const }))).catch((): ProviderCandidate[] => []),
      this.netease.search(query, quality, atmos).then(tracks => tracks.map(track => ({ track, source: 'netease' as const }))).catch((): ProviderCandidate[] => []),
      this.joox.search(query, quality, atmos).then(tracks => tracks.map(track => ({ track, source: 'joox' as const }))).catch((): ProviderCandidate[] => []),
    ]);

    // Preserve source ranking, but attach only verified same-recording alternatives.
    const candidates = results.flat();
    return candidates.map(candidate => {
      const fallbacks = candidates
        .filter(other => other.source !== candidate.source && sameRecording(candidate.track, other.track))
        .map(other => this.toPayload(other.track, other.source))
        .slice(0, 4);
      return this.wrapTrack(candidate.track, candidate.source, fallbacks);
    });
  }

  async getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    return (await this.getStreamWithFallback(trackId, quality, atmos))?.stream ?? null;
  }

  // Resolve only the source represented by the selected browser row. Cross-provider
  // fallbacks can be a remix or alternate recording even when metadata looks similar.
  async getSelectedStream(trackId: string, quality: Quality, atmos: string): Promise<{ stream: QobuzStream; upstreamId: string } | null> {
    const payload = this.decodeTrack(trackId);
    if (!payload) return null;
    try {
      const stream = await this.providerStream(payload, quality, atmos);
      if (!stream) return null;
      const selected = {
        source: payload.source,
        id: payload.id,
        title: payload.title,
        artist: payload.artist,
        duration: payload.duration,
        isrc: payload.isrc,
      };
      return { stream, upstreamId: this.encodePayload(selected) };
    } catch {
      return null;
    }
  }

  async getStreamWithFallback(trackId: string, quality: Quality, atmos: string): Promise<{ stream: QobuzStream; upstreamId: string } | null> {
    const payload = this.decodeTrack(trackId);
    if (!payload) return null;
    for (const candidate of [payload, ...(payload.fallbacks ?? [])]) {
      try {
        const stream = await this.providerStream(candidate, quality, atmos);
        if (stream) return { stream, upstreamId: this.encodePayload(candidate) };
      } catch {
        // Continue after a source-specific 404, timeout, or malformed response.
      }
    }
    return null;
  }

  private providerStream(payload: Omit<TrackPayload, 'fallbacks'>, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    if (payload.source === 'muzo') return this.muzo.getStream(payload.id, quality, atmos);
    if (payload.source === 'kuwo') return this.kuwo.getStream(payload.id, quality, atmos);
    if (payload.source === 'kugou') return this.kugou.getStream(payload.id, quality, atmos);
    if (payload.source === 'netease') return this.netease.getStream(payload.id, quality, atmos);
    return this.joox.getStream(payload.id, quality, atmos);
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

  isNeteaseTrack(trackId: string): boolean {
    return this.decodeTrack(trackId)?.source === 'netease';
  }

  async fetchMuzoAudio(trackId: string, request: Request, resolvedUrl?: string): Promise<Response> {
    const payload = this.decodeTrack(trackId);
    if (!payload || payload.source !== 'muzo') return new Response('Not found', { status: 404 });
    return this.muzo.fetchAudio(payload.id, request, resolvedUrl);
  }

  private toPayload(track: QobuzTrack, source: TrackPayload['source']): Omit<TrackPayload, 'fallbacks'> {
    return { source, id: track.upstreamId, title: track.title, artist: track.artist, duration: track.duration, isrc: track.isrc };
  }

  private encodePayload(payload: Omit<TrackPayload, 'fallbacks'>): string {
    return 'primary1_' + Buffer.from(JSON.stringify(payload)).toString('base64url');
  }

  private wrapTrack(track: QobuzTrack, source: TrackPayload['source'], fallbacks: Array<Omit<TrackPayload, 'fallbacks'>>): QobuzTrack {
    const payload: TrackPayload = { ...this.toPayload(track, source), fallbacks };
    return { ...track, upstreamId: this.encodePayload(payload) };
  }

  private decodeTrack(value: string): TrackPayload | null {
    if (!value.startsWith('primary1_')) return null;
    try {
      const parsed = JSON.parse(Buffer.from(value.slice(9), 'base64url').toString('utf8')) as Record<string, any>;
      if (!parsed || typeof parsed !== 'object' ||
          (parsed.fallbacks !== undefined && (!Array.isArray(parsed.fallbacks) || parsed.fallbacks.length > 20 ||
            parsed.fallbacks.some((item: unknown) => !isValidPayload(item)))) ||
          !isValidPayload(parsed)) return null;
      return parsed as TrackPayload;
    } catch { return null; }
  }
}


function isValidPayload(value: any): value is Omit<TrackPayload, 'fallbacks'> {
  return value && ['muzo', 'kuwo', 'kugou', 'netease', 'joox'].includes(value.source) &&
    typeof value.id === 'string' && value.id.length > 0 &&
    typeof value.title === 'string' && value.title.length > 0 &&
    (value.artist === undefined || typeof value.artist === 'string') &&
    (value.duration === undefined || (typeof value.duration === 'number' && Number.isFinite(value.duration))) &&
    (value.isrc === undefined || typeof value.isrc === 'string') &&
    (value.source !== 'netease' || /^\d+$/.test(value.id));
}

function sameRecording(a: QobuzTrack, b: QobuzTrack): boolean {
  const isrcA = normalizeIsrc(a.isrc);
  const isrcB = normalizeIsrc(b.isrc);
  if (isrcA && isrcB) return isrcA === isrcB;
  if (!normalizeTrackText(a.title) || normalizeTrackText(a.title) !== normalizeTrackText(b.title)) return false;
  const artistsA = artistTokens(a.artist);
  const artistsB = artistTokens(b.artist);
  if (artistsA.length && artistsB.length && !artistsA.some(artist => artistsB.includes(artist))) return false;
  if (a.duration !== undefined && b.duration !== undefined) {
    const tolerance = Math.max(4, Math.round(Math.max(a.duration, b.duration) * 0.03));
    if (Math.abs(a.duration - b.duration) > tolerance) return false;
  }
  return true;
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
    .map(part => canonicalArtistToken(normalizeTrackText(part)))
    .filter(Boolean);
}

/**
 * C418 is Daniel Rosenfeld's artist name. Catalogs inconsistently expose
 * the stage name and legal name, so treat these two exact normalized names
 * as one artist for same-recording fallback and cross-provider matching.
 */
function canonicalArtistToken(value: string): string {
  return value === "c418" || value === "danielrosenfeld" ? "c418" : value;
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
