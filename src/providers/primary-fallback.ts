import type { Config } from '../config.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { MonochromeProvider } from './monochrome.js';
import { NeteaseProvider } from './netease.js';
import { JooxProvider } from './joox.js';
import { PublicFallbackProvider } from './public-fallback.js';

export type TrackSource = 'arcod' | 'catalog' | 'netease' | 'joox' | 'monochrome';
export type TrackCandidate = { source: TrackSource; id: string };
export type TrackPayload = {
  source: TrackSource;
  id: string;
  candidates?: TrackCandidate[];
  title: string;
  artist?: string;
  duration?: number;
  isrc?: string;
  vocaDbId?: number;
};

/** Aggregates every verified FLAC-capable catalog, then resolves the selected recording from its exact source candidates. */
export class PrimaryFallbackProvider extends MonochromeProvider implements QobuzProvider {
  private readonly arcod: PublicFallbackProvider;
  private readonly catalog: PublicFallbackProvider;
  private readonly netease: NeteaseProvider;
  private readonly joox: JooxProvider;

  constructor(config: Config) {
    super(config);
    this.arcod = new PublicFallbackProvider(config, 'arcod');
    this.catalog = new PublicFallbackProvider(config, undefined, ['arcod']);
    this.netease = new NeteaseProvider(config);
    this.joox = new JooxProvider();
  }

  async search(query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    const firstPass = await this.searchAllSources(query, quality, atmos);
    const vocaloidSongs = await this.searchVocaDb(query);
    const shouldExpand = /[\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}]/u.test(query) || vocaloidSongs.length > 0 || firstPass.length < 8;
    const expanded: Array<{ track: QobuzTrack; source: TrackSource; vocaDbId?: number }> = [
      ...firstPass.map(item => ({ ...item })),
    ];

    if (shouldExpand && vocaloidSongs.length) {
      const variants = new Map<string, { query: string; songId: number }>();
      for (const song of vocaloidSongs) {
        const artist = song.artist;
        for (const title of song.names) {
          const variant = [title, artist].filter(Boolean).join(' ').trim();
          const key = normalizeTrackText(variant);
          if (!variant || !key || key === normalizeTrackText(query) || variants.has(key)) continue;
          variants.set(key, { query: variant, songId: song.id });
        }
      }
      const selectedVariants = [...variants.values()].slice(0, 3);
      const variantResults = await Promise.all(selectedVariants.map(async variant => {
        const rows = await this.searchAllSources(variant.query, quality, atmos);
        return rows.map(item => ({ ...item, vocaDbId: variant.songId }));
      }));
      expanded.push(...variantResults.flat());
    }

    return this.mergeAndWrap(expanded);
  }

  async getStream(trackId: string, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    const payload = this.decodeTrack(trackId);
    if (!payload) return null;
    const candidates = payload.candidates?.length
      ? payload.candidates
      : [{ source: payload.source, id: payload.id }];
    for (const candidate of candidates) {
      try {
        let stream: QobuzStream | null = null;
        if (candidate.source === 'arcod') stream = await this.arcod.getStream(candidate.id, quality, atmos);
        else if (candidate.source === 'catalog') stream = await this.catalog.getStream(candidate.id, quality, atmos);
        else if (candidate.source === 'netease') stream = await this.netease.getStream(candidate.id, quality, atmos);
        else if (candidate.source === 'joox') stream = await this.joox.getStream(candidate.id, quality, atmos);
        else if (candidate.source === 'monochrome') stream = await super.getStream(candidate.id, quality, atmos);
        if (stream) return stream;
      } catch {
        // A provider failure must not hide valid candidates from other catalogs.
      }
    }
    return null;
  }

  private async searchAllSources(query: string, quality: Quality, atmos: string): Promise<Array<{ track: QobuzTrack; source: TrackSource }>> {
    const sources: Array<{ source: TrackSource; search: () => Promise<QobuzTrack[]> }> = [
      { source: 'arcod', search: () => this.arcod.search(query, quality, atmos) },
      { source: 'catalog', search: () => this.catalog.search(query, quality, atmos) },
      { source: 'netease', search: () => this.netease.search(query, quality, atmos) },
      { source: 'joox', search: () => this.joox.search(query, quality, atmos) },
      { source: 'monochrome', search: () => super.search(query, quality, atmos) },
    ];
    const results = await Promise.all(sources.map(async item => {
      try {
        const tracks = await withTimeout(item.search(), item.source === 'monochrome' ? 6000 : 5000);
        return tracks.map(track => ({ track, source: item.source }));
      } catch {
        return [];
      }
    }));
    return results.flat();
  }

  private async searchVocaDb(query: string): Promise<Array<{ id: number; artist?: string; names: string[] }>> {
    try {
      const url = new URL('https://vocadb.net/api/songs');
      url.searchParams.set('query', query);
      url.searchParams.set('maxResults', '8');
      url.searchParams.set('getTotalCount', 'false');
      url.searchParams.set('nameMatchMode', 'Auto');
      url.searchParams.set('fields', 'AdditionalNames,Artists,MainPicture,ThumbUrl');
      url.searchParams.set('lang', 'Default');
      const response = await fetch(url, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(3000),
      });
      if (!response.ok) return [];
      const body: unknown = await response.json();
      if (!isRecord(body) || !Array.isArray(body.items)) return [];
      return body.items.filter(isRecord).flatMap(item => {
        const id = Number(item.id);
        if (!Number.isInteger(id) || id <= 0) return [];
        const names = new Set<string>();
        for (const value of [item.name, item.defaultName]) if (typeof value === 'string' && value.trim()) names.add(value.trim());
        if (typeof item.additionalNames === 'string') {
          for (const value of item.additionalNames.split(',')) if (value.trim()) names.add(value.trim());
        }
        const artist = typeof item.artistString === 'string' && item.artistString.trim() ? item.artistString.trim() : undefined;
        return names.size ? [{ id, artist, names: [...names].slice(0, 4) }] : [];
      });
    } catch {
      // VocaDB is metadata enrichment only; its outage must never break music search.
      return [];
    }
  }

  private mergeAndWrap(items: Array<{ track: QobuzTrack; source: TrackSource; vocaDbId?: number }>): QobuzTrack[] {
    const groups: Array<{ items: typeof items; vocaDbIds: Set<number> }> = [];
    for (const item of items) {
      const group = groups.find(candidate =>
        (item.vocaDbId !== undefined && candidate.vocaDbIds.has(item.vocaDbId)) ||
        candidate.items.some(existing => sameRecording(existing.track, item.track))
      );
      if (group) {
        if (item.vocaDbId !== undefined) group.vocaDbIds.add(item.vocaDbId);
        if (!group.items.some(existing => existing.source === item.source && existing.track.upstreamId === item.track.upstreamId))
          group.items.push(item);
      } else {
        groups.push({ items: [item], vocaDbIds: new Set(item.vocaDbId === undefined ? [] : [item.vocaDbId]) });
      }
    }

    return groups.map(group => {
      const ordered = [...group.items].sort((a, b) => sourcePriority(a.source) - sourcePriority(b.source));
      const preferred = ordered[0]!;
      const candidates = ordered.map(item => ({ source: item.source, id: item.track.upstreamId }));
      const payload: TrackPayload = {
        source: candidates[0]!.source,
        id: candidates[0]!.id,
        candidates,
        title: preferred.track.title,
        artist: preferred.track.artist,
        duration: preferred.track.duration,
        isrc: preferred.track.isrc,
        vocaDbId: group.vocaDbIds.values().next().value,
      };
      const track = preferred.track;
      return {
        ...track,
        format: group.items.some(item => item.track.format?.toLowerCase() === 'flac' || item.source === 'monochrome') ? 'flac' : track.format,
        audioQuality: group.items.some(item => item.track.format?.toLowerCase() === 'flac' || item.source === 'monochrome') ? 'LOSSLESS' : track.audioQuality,
        upstreamId: 'primary1_' + Buffer.from(JSON.stringify(payload)).toString('base64url'),
      };
    });
  }

  private decodeTrack(value: string): TrackPayload | null {
    if (!value.startsWith('primary1_')) return null;
    try {
      const parsed = JSON.parse(Buffer.from(value.slice(9), 'base64url').toString('utf8')) as Record<string, unknown>;
      const validSource = (source: unknown): source is TrackSource =>
        source === 'arcod' || source === 'catalog' || source === 'netease' || source === 'joox' || source === 'monochrome';
      if (!validSource(parsed.source) || typeof parsed.id !== 'string' || !parsed.id ||
          typeof parsed.title !== 'string' || !parsed.title ||
          (parsed.artist !== undefined && typeof parsed.artist !== 'string') ||
          (parsed.duration !== undefined && (typeof parsed.duration !== 'number' || !Number.isFinite(parsed.duration))) ||
          (parsed.isrc !== undefined && typeof parsed.isrc !== 'string')) return null;
      if (parsed.source === 'netease' && !/^\\d+$/.test(parsed.id)) return null;
      const candidates = Array.isArray(parsed.candidates)
        ? parsed.candidates.filter((candidate): candidate is TrackCandidate =>
            isRecord(candidate) && validSource(candidate.source) && typeof candidate.id === 'string' && !!candidate.id)
        : undefined;
      return { ...(parsed as unknown as TrackPayload), candidates: candidates?.length ? candidates : undefined };
    } catch { return null; }
  }
}

function sourcePriority(source: TrackSource): number {
  return source === 'arcod' ? 0 : source === 'catalog' ? 1 : source === 'netease' ? 2 : source === 'joox' ? 3 : 4;
}

function sameRecording(a: QobuzTrack, b: QobuzTrack): boolean {
  const aIsrc = normalizeIsrc(a.isrc), bIsrc = normalizeIsrc(b.isrc);
  if (aIsrc && bIsrc) return aIsrc === bIsrc;
  const titleA = normalizeTrackText(a.title), titleB = normalizeTrackText(b.title);
  if (!titleA || !titleB || titleA !== titleB) return false;
  const artistsA = artistTokens(a.artist), artistsB = artistTokens(b.artist);
  if (!artistsA.length || !artistsB.length || !artistsA.some(artist => artistsB.includes(artist))) return false;
  return a.duration === undefined || b.duration === undefined || Math.abs(a.duration - b.duration) <= 8;
}

function normalizeIsrc(value?: string): string {
  return (value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('source timeout')), ms);
    promise.then(value => { clearTimeout(timer); resolve(value); }, error => { clearTimeout(timer); reject(error); });
  });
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
