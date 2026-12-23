import type { Config } from '../config.js';
import { coreTitle, normalizeTrackText } from '../normalize.js';
import { creditedVoices, isRomanizationOf, isSynthVoice, splitArtists, voicesConflict } from '../romanize.js';
import { TtlCache } from '../cache.js';
import { keepAlive } from '../request-context.js';
import { readShared, writeShared } from '../shared-cache.js';
import { SingleFlight } from '../single-flight.js';
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality } from '../types.js';
import { NeteaseProvider } from './netease.js';
import { JooxProvider } from './joox.js';
import { MuzoProvider } from './muzo.js';
import { KuwoProvider } from './kuwo.js';
import { KugouProvider } from './kugou.js';

// When the selected source is still silent after this long, the same recording
// is also requested from the next one.
const HEDGE_DELAY_MS = 500;
// How long a certain match waits for slower catalogs that could only add rows.
const SEARCH_PATIENCE_MS = 1200;
// Muzo is the preferred source, so both a search and a playback give it this
// long before they settle for the same recording from another source.
const MUZO_PATIENCE_MS = 2500;
// Resolved CDN links are short-lived; /audio renews one that expires sooner.
const READY_STREAM_TTL_MS = 8 * 60_000;
const ALL_SOURCES = ['muzo', 'kuwo', 'kugou', 'netease', 'joox'] as const;
type Source = typeof ALL_SOURCES[number];

export interface CatalogSearchOptions {
  useMuzo?: boolean;
  /** Called with the rows found so far while slower catalogs are still searching. */
  onEarlyRows?: (tracks: QobuzTrack[]) => void;
  /** Lets the search return without the slower catalogs. */
  isEnough?: (tracks: QobuzTrack[], muzoIsLate: boolean) => boolean;
  /** Called with every row after such an early return. */
  onAllRows?: (tracks: QobuzTrack[]) => void;
}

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
 */
export class PrimaryFallbackProvider implements QobuzProvider {
  private readonly netease: NeteaseProvider;
  private readonly joox: JooxProvider;
  private readonly muzo: MuzoProvider;
  private readonly kuwo: KuwoProvider;
  private readonly kugou: KugouProvider;
  private readonly readyStreams = new TtlCache<QobuzStream>(READY_STREAM_TTL_MS);
  private readonly resolving = new SingleFlight<QobuzStream | null>();

  constructor(config: Config) {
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
  async searchCatalogs(query: string, quality: Quality, atmos: string, options: CatalogSearchOptions = {}): Promise<QobuzTrack[]> {
    const { useMuzo = true, onEarlyRows, isEnough, onAllRows } = options;
    const sources = ALL_SOURCES.filter(source => useMuzo || source !== 'muzo');
    const startedAt = Date.now();
    const timings: Record<string, number> = {};
    const rows = new Map<Source, QobuzTrack[]>();
    const failures = new Map<Source, unknown>();
    const run = async (source: Source, search: () => Promise<QobuzTrack[]>) => {
      try { rows.set(source, (await search()).map(track => this.wrapTrack(track, source, []))); }
      catch (error) { failures.set(source, error); }
      finally { timings[source] = Date.now() - startedAt; }
    };
    const collected = () => sources.flatMap(source => rows.get(source) ?? []);

    const searches = new Map<Source, Promise<void>>();
    for (const source of sources) if (source !== 'joox') searches.set(source, run(source, () => this[source].search(query, quality, atmos)));
    const others = Promise.all(searches.values());
    searches.set('joox', run('joox', () => this.joox.search(query, quality, atmos, others)));
    const all = Promise.all(searches.values()).then(() => {
      console.log(JSON.stringify({ level: 'info', code: 'SEARCH_TIMING', ms: Date.now() - startedAt, providers: timings,
        rows: Object.fromEntries([...rows].map(([source, found]) => [source, found.length])) }));
      // A quota or outage at one provider is otherwise invisible in the logs.
      for (const [provider, reason] of failures) console.warn(JSON.stringify({ level: 'warn', code: 'PROVIDER_SEARCH_FAILED',
        provider, message: reason instanceof Error ? reason.message : String(reason) }));
    });

    // Kuwo and Kugou answer first and usually carry the song, so playback can be
    // prepared, and sometimes the answer sent, before the slowest catalog is done.
    const early = Promise.all([searches.get('kuwo'), searches.get('kugou')]).then(async () => {
      if (rows.size + failures.size < sources.length) onEarlyRows?.(collected());
      if (!isEnough) return false;
      const until = (ms: number) => new Promise(resolve => setTimeout(resolve, Math.max(0, ms - (Date.now() - startedAt))));
      await Promise.all([until(SEARCH_PATIENCE_MS), Promise.race([searches.get('muzo'), until(MUZO_PATIENCE_MS)])]);
      return rows.size + failures.size < sources.length && isEnough(collected(), searches.has('muzo') && timings.muzo === undefined);
    }).catch(() => false);
    const finished = await Promise.race([all.then(() => true), early.then(enough => enough ? false : all.then(() => true))]);
    if (!finished) {
      keepAlive(all.then(() => onAllRows?.(collected())));
      return collected();
    }
    if (failures.size === sources.length) throw new Error('ALL_PROVIDERS_FAILED');
    return collected();
  }

  /**
   * Attach verified same-recording alternatives from the other providers.
   * Comparison keys are computed once per track: doing it per pair is what
   * made large result sets exceed the Worker CPU limit.
   */
  linkFallbacks(tracks: QobuzTrack[], query = ''): QobuzTrack[] {
    const wantedVoices = creditedVoices(query);
    const recordings = tracks.map(track => {
      const payload = this.decodeTrack(track.upstreamId);
      return payload ? { payload, key: recordingKey(track, payload) } : null;
    });
    return tracks.map((track, index) => {
      const own = recordings[index];
      if (!own) return track;
      const fallbacks: Array<Omit<TrackPayload, 'fallbacks'>> = [];
      const used = new Set<string>([own.payload.source]);
      // Muzo often leaves the voice out, while Echo's query still names it.
      const key = own.key.voices.length ? own.key : { ...own.key, voices: wantedVoices };
      const same = recordings.filter(other => other !== null && other !== own && sameRecording(key, other.key)) as Array<NonNullable<typeof own>>;
      // With neither a length nor a voice to go by, versions sung by different voices cannot be told apart.
      const unclear = !key.voices.length && key.duration === undefined &&
        same.some(a => same.some(b => voicesConflict(a.key.voices, b.key.voices)));
      const sharesVoice = (other: NonNullable<typeof own>) => Number(other.key.voices.some(voice => key.voices.includes(voice)));
      const usable = unclear ? [] : same.sort((a, b) => sharesVoice(b) - sharesVoice(a));
      for (const other of usable) {
        if (used.has(other.payload.source)) continue;
        used.add(other.payload.source);
        const { fallbacks: _nested, ...payload } = other.payload;
        fallbacks.push(payload);
      }
      // A second copy in the same catalog is the last resort when the first has no
      // FLAC. Muzo is left out, because every lookup there costs a credit.
      const copy = own.payload.source === 'muzo' ? undefined : usable.find(other => other.payload.source === own.payload.source && other.payload.id !== own.payload.id);
      if (copy) {
        const { fallbacks: _nested, ...payload } = copy.payload;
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
      const stream = await this.providerStream(payload, quality, atmos, true);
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
    // Fallbacks are the same recording, so Muzo goes first wherever it has it.
    if (quality === 'LOSSLESS') candidates.sort((a, b) => Number(b.source === 'muzo') - Number(a.source === 'muzo'));
    return this.firstStream(candidates, quality, atmos);
  }

  /**
   * Resolve a result Echo is about to ask for. Muzo is left out because every
   * lookup there costs a credit, and Echo does not play everything it finds.
   */
  prepare(trackId: string): void {
    const payload = this.decodeTrack(trackId);
    const candidates = payload ? freeCandidates(payload) : [];
    if (candidates.length) keepAlive(this.firstStream(candidates, 'LOSSLESS', 'auto', true));
  }

  private firstStream(candidates: Array<Omit<TrackPayload, 'fallbacks'>>, quality: Quality, atmos: string, prepared = false): Promise<{ stream: QobuzStream; upstreamId: string } | null> {
    const startedAt = Date.now();
    const attempts: Array<{ source: string; ms: number; ok: boolean }> = [];
    let next = 0, running = 0, finished = false, muzoRunning = false;
    let held: { stream: QobuzStream; upstreamId: string } | undefined;
    let hedge: ReturnType<typeof setTimeout> | undefined;
    let patience: ReturnType<typeof setTimeout> | undefined;

    return new Promise(resolve => {
      const finish = (result: { stream: QobuzStream; upstreamId: string } | null) => {
        finished = true;
        clearTimeout(hedge);
        clearTimeout(patience);
        console.log(JSON.stringify({ level: 'info', code: 'STREAM_TIMING', prepared, ms: Date.now() - startedAt, attempts }));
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
        if (candidate.source === 'muzo') muzoRunning = true;
        const began = Date.now();
        const attempt = (async () => this.providerStream(candidate, quality, atmos))().catch(() => null).then(stream => {
          // A null is a source-specific 404, timeout, or malformed response.
          running--;
          if (candidate.source === 'muzo') muzoRunning = false;
          if (finished) return;
          attempts.push({ source: candidate.source, ms: Date.now() - began, ok: !!stream });
          const found = stream ? { stream, upstreamId: this.encodePayload(candidate) } : undefined;
          const remaining = MUZO_PATIENCE_MS - (Date.now() - startedAt);
          if (found && muzoRunning && quality === 'LOSSLESS' && remaining > 0) {
            // Ready to step in the moment Muzo fails or takes too long.
            held = found;
            patience = setTimeout(() => finish(found), remaining);
          } else if (found ?? held) finish((found ?? held)!);
          else startNext();
        });
        // Keep a paid Muzo lookup even if another source answers first.
        if (candidate.source === 'muzo') keepAlive(attempt);
        // Lower qualities may legitimately differ per source, so only identical
        // lossless recordings compete, and two at a time to keep connections free.
        const following = candidates[next];
        if (quality === 'LOSSLESS' && running < 2 && following)
          hedge = setTimeout(startNext, prepared || this.resolving.has(streamKey(following)) ? 0 : HEDGE_DELAY_MS);
      };
      startNext();
    });
  }

  private async readyStream(payload: Omit<TrackPayload, 'fallbacks'>): Promise<QobuzStream | undefined> {
    const key = streamKey(payload);
    const known = this.readyStreams.get(key);
    if (known) return known;
    const shared = await readShared<{ stream: QobuzStream; expiresAt: number }>(key);
    return shared && shared.expiresAt > Date.now() ? shared.stream : undefined;
  }

  /** Lossless streams outside Muzo are shared between preparing and playing. */
  private async providerStream(payload: Omit<TrackPayload, 'fallbacks'>, quality: Quality, atmos: string, renew = false): Promise<QobuzStream | null> {
    if (payload.source === 'muzo' || quality !== 'LOSSLESS') return this.resolveStream(payload, quality, atmos);
    const key = streamKey(payload);
    if (renew && payload.source === 'kugou') this.kugou.forget(payload.id);
    return this.resolving.run(renew ? key + ':renew' : key, async () => {
      const ready = renew ? undefined : await this.readyStream(payload);
      if (ready) return ready;
      const stream = await this.resolveStream(payload, quality, atmos);
      if (stream) {
        this.readyStreams.set(key, stream);
        writeShared(key, { stream, expiresAt: Date.now() + READY_STREAM_TTL_MS }, READY_STREAM_TTL_MS);
      }
      return stream;
    });
  }

  private resolveStream(payload: Omit<TrackPayload, 'fallbacks'>, quality: Quality, atmos: string): Promise<QobuzStream | null> {
    if (payload.source === 'muzo') return this.muzo.getStream(payload.id, quality, atmos);
    if (payload.source === 'kuwo') return this.kuwo.getStream(payload.id, quality, atmos);
    if (payload.source === 'kugou') return this.kugou.getStream(payload.id, quality, atmos);
    if (payload.source === 'netease') return this.netease.getStream(payload.id, quality, atmos);
    return this.joox.getStream(payload.id, quality, atmos);
  }


  hasFallback(trackId: string): boolean {
    const payload = this.decodeTrack(trackId);
    return !!payload?.fallbacks?.some(item => item.source !== payload.source);
  }

  /** Echo falls back to Opus here, so record what was tried and what was known about it. */
  logUnplayable(trackId: string): void {
    const payload = this.decodeTrack(trackId);
    if (payload) console.warn(JSON.stringify({ level: 'warn', code: 'NO_PLAYABLE_SOURCE', source: payload.source, title: payload.title,
      artist: payload.artist, duration: payload.duration ?? null, fallbacks: (payload.fallbacks ?? []).map(item => item.source) }));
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


const streamKey = (payload: Omit<TrackPayload, 'fallbacks'>) => 'stream:' + payload.source + ':' + payload.id;

/** The result itself and its same-recording fallbacks, as far as they cost no credits. */
function freeCandidates(payload: TrackPayload): Array<Omit<TrackPayload, 'fallbacks'>> {
  const { fallbacks = [], ...own } = payload;
  return [own, ...fallbacks].filter(candidate => candidate.source !== 'muzo').slice(0, 2);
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

/** The payload keeps the catalog's own names, which may credit a voice that the requested names leave out. */
function recordingKey(track: QobuzTrack, catalog: { title: string; artist?: string }): RecordingKey {
  const names = splitArtists(track.artist);
  return {
    isrc: normalizeIsrc(track.isrc), title: normalizeTrackText(track.title),
    core: normalizeTrackText(coreTitle(track.title)), artists: names.filter(name => !isSynthVoice(name)).flatMap(artistTokens),
    voices: creditedVoices(catalog.title, catalog.artist), duration: track.duration,
  };
}

/** Remixes, covers and live versions keep a different title, artist or duration and are never linked. */
function sameRecording(a: RecordingKey, b: RecordingKey): boolean {
  if (a.isrc && b.isrc) return a.isrc === b.isrc;
  if (!a.core || a.core !== b.core || voicesConflict(a.voices, b.voices)) return false;
  // A synth voice such as 重音テト also sings covers, so it is proof only when
  // neither catalog names anyone else.
  const [mine, theirs] = a.artists.length || b.artists.length ? [a.artists, b.artists] : [a.voices, b.voices];
  if (!mine.some(artist => theirs.includes(artist))) {
    // Muzo romanizes Japanese names, the other catalogs do not.
    if (!mine.some(x => theirs.some(y => isRomanizationOf(x, y) || isRomanizationOf(y, x)))) return false;
    if (a.duration === undefined || b.duration === undefined) return false;
  }
  // Muzo does not always state a length. The same title, artist and voice are enough then.
  if (a.duration === undefined || b.duration === undefined) return true;
  const tolerance = Math.max(4, Math.round(Math.max(a.duration, b.duration) * 0.03));
  return Math.abs(a.duration - b.duration) <= tolerance;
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

