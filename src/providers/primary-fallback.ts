import type { Config } from '../config.js';
import { coreTitle, normalizeTrackText } from '../normalize.js';
import { isRomanizationOf, isSynthVoice, splitArtists } from '../romanize.js';
import { keepAlive } from '../request-context.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';
import { JooxProvider } from './joox.js';
import { MuzoProvider } from './muzo.js';
import { KuwoProvider } from './kuwo.js';
import { KugouProvider } from './kugou.js';

// Echo gives up after ten seconds. When the selected source is still silent
// after this long, the same recording is also requested from the next one.
const HEDGE_DELAY_MS = 1500;

export type TrackPayload = {
  source: 'muzo' | 'kuwo' | 'kugou' | 'netease' | 'joox';
  id: string;
  title: string;
  artist?: string;
  duration?: number;
  isrc?: string;
  fallbacks?: Array<Omit<TrackPayload, 'fallbacks'>>;
};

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
    return this.linkFallbacks(await this.searchCatalogs(query, quality, atmos));
  }

  /** Every provider's rows in a fixed provider order, without fallback links. */
  async searchCatalogs(query: string, quality: Quality, atmos: string, useMuzo = true): Promise<QobuzTrack[]> {
    const sources = useMuzo ? ['muzo', 'kuwo', 'kugou', 'netease', 'joox'] as const : ['kuwo', 'kugou', 'netease', 'joox'] as const;
    const startedAt = Date.now();
    const timings: Record<string, number> = {};
    const timed = async (source: TrackPayload['source'], search: () => Promise<QobuzTrack[]>) => {
      try { return await search(); } finally { timings[source] = Date.now() - startedAt; }
    };
    const others = sources.filter(source => source !== 'joox').map(source => timed(source, () => this[source].search(query, quality, atmos)));
    const joox = timed('joox', () => this.joox.search(query, quality, atmos, Promise.allSettled(others)));
    const results = await Promise.allSettled([...others, joox]);
    console.log(JSON.stringify({ level: 'info', code: 'SEARCH_TIMING', ms: Date.now() - startedAt, providers: timings }));
    // A quota or outage at one provider is otherwise invisible in the logs.
    results.forEach((result, index) => {
      if (result.status === 'rejected') console.warn(JSON.stringify({ level: 'warn', code: 'PROVIDER_SEARCH_FAILED',
        provider: sources[index], message: result.reason instanceof Error ? result.reason.message : String(result.reason) }));
    });
    if (results.every(result => result.status === 'rejected')) throw new Error('ALL_PROVIDERS_FAILED');
    return results.flatMap((result, index) => result.status === 'fulfilled'
      ? result.value.map(track => this.wrapTrack(track, sources[index]!, [])) : []);
  }

  /**
   * Attach verified same-recording alternatives from the other providers.
   * Comparison keys are computed once per track: doing it per pair is what
   * made large result sets exceed the Worker CPU limit.
   */
  linkFallbacks(tracks: QobuzTrack[]): QobuzTrack[] {
    const recordings = tracks.map(track => {
      const payload = this.decodeTrack(track.upstreamId);
      return payload ? { payload, key: recordingKey(track) } : null;
    });
    return tracks.map((track, index) => {
      const own = recordings[index];
      if (!own) return track;
      const fallbacks: Array<Omit<TrackPayload, 'fallbacks'>> = [];
      const used = new Set<string>([own.payload.source]);
      for (const other of recordings) {
        if (!other || used.has(other.payload.source) || !sameRecording(own.key, other.key)) continue;
        used.add(other.payload.source);
        const { fallbacks: _nested, ...payload } = other.payload;
        fallbacks.push(payload);
      }
      return { ...track, upstreamId: this.encodePayload({ ...own.payload, fallbacks } as TrackPayload) };
    });
  }

  async getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    return (await this.getStreamWithFallback(trackId, quality, atmos))?.stream ?? null;
  }

  // Resolve only the exact source in this ID. /audio uses it to renew an expired
  // URL, because switching provider in the middle of a song would corrupt playback.
  async getSelectedStream(trackId: string, quality: Quality, atmos: string): Promise<{ stream: QobuzStream; upstreamId: string } | null> {
    const payload = this.decodeTrack(trackId);
    if (!payload) return null;
    try {
      const stream = await this.providerStream(payload, quality, atmos);
      if (!stream) return null;
      // Keep the original signed public-result identity all the way to /audio.
      return { stream, upstreamId: trackId };
    } catch {
      return null;
    }
  }

  async getStreamWithFallback(trackId: string, quality: Quality, atmos: string): Promise<{ stream: QobuzStream; upstreamId: string } | null> {
    const payload = this.decodeTrack(trackId);
    if (!payload) return null;
    const candidates = [payload, ...(payload.fallbacks ?? [])];
    const startedAt = Date.now();
    const attempts: Array<{ source: string; ms: number; ok: boolean }> = [];
    let next = 0, running = 0, finished = false;
    let hedge: ReturnType<typeof setTimeout> | undefined;

    return new Promise(resolve => {
      const finish = (result: { stream: QobuzStream; upstreamId: string } | null) => {
        finished = true;
        clearTimeout(hedge);
        console.log(JSON.stringify({ level: 'info', code: 'STREAM_TIMING', ms: Date.now() - startedAt, attempts }));
        resolve(result);
      };
      const startNext = () => {
        clearTimeout(hedge);
        const candidate = candidates[next];
        if (!candidate) { if (!running) finish(null); return; }
        // Muzo has a small daily quota, so it never runs merely as a precaution.
        if (running && candidate.source === 'muzo') return;
        next++;
        running++;
        const began = Date.now();
        const attempt = (async () => this.providerStream(candidate, quality, atmos))().catch(() => null).then(stream => {
          // A null is a source-specific 404, timeout, or malformed response.
          running--;
          if (finished) return;
          attempts.push({ source: candidate.source, ms: Date.now() - began, ok: !!stream });
          if (stream) finish({ stream, upstreamId: this.encodePayload(candidate) });
          else startNext();
        });
        // Keep a paid Muzo lookup even if another source answers first.
        if (candidate.source === 'muzo') keepAlive(attempt);
        // Lower qualities may legitimately differ per source, so only identical
        // lossless recordings compete, and two at a time to keep connections free.
        if (quality === 'LOSSLESS' && running < 2) hedge = setTimeout(startNext, HEDGE_DELAY_MS);
      };
      startNext();
    });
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

type RecordingKey = { isrc: string; title: string; core: string; artists: string[]; voices: string[]; duration?: number };

function recordingKey(track: QobuzTrack): RecordingKey {
  const names = splitArtists(track.artist);
  return {
    isrc: normalizeIsrc(track.isrc), title: normalizeTrackText(track.title),
    core: normalizeTrackText(coreTitle(track.title)), artists: names.filter(name => !isSynthVoice(name)).flatMap(artistTokens),
    voices: names.filter(isSynthVoice).flatMap(artistTokens), duration: track.duration,
  };
}

/** Remixes, covers and live versions keep a different title, artist or duration and are never linked. */
function sameRecording(a: RecordingKey, b: RecordingKey): boolean {
  if (a.isrc && b.isrc) return a.isrc === b.isrc;
  if (!a.core || a.core !== b.core) return false;
  // A synth voice such as 重音テト also sings covers, so it is proof only when
  // neither catalog names anyone else.
  const [mine, theirs] = a.artists.length || b.artists.length ? [a.artists, b.artists] : [a.voices, b.voices];
  if (!mine.some(artist => theirs.includes(artist))) {
    // Muzo romanizes Japanese names, the other catalogs do not.
    if (!mine.some(x => theirs.some(y => isRomanizationOf(x, y) || isRomanizationOf(y, x)))) return false;
    if (a.duration === undefined || b.duration === undefined) return false;
  }
  // Titles that differ only by credits or a translation also need matching durations.
  if (a.duration === undefined || b.duration === undefined) return a.title === b.title;
  const tolerance = Math.max(4, Math.round(Math.max(a.duration, b.duration) * 0.03));
  return Math.abs(a.duration - b.duration) <= tolerance;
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

export { normalizeTrackText };
