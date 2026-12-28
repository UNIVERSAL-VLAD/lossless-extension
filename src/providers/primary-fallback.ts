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
// Most songs Muzo lists have no FLAC there, so the next source starts almost at
// once. A Muzo answer that is already known still comes before it.
const MUZO_HEAD_START_MS = 100;
const MAX_COMPETING = 3;
// Copies one search may resolve in advance.
const MAX_PREPARED = 4;
// Echo gives up on a silent request after 10 seconds.
const PLAYBACK_DEADLINE_MS = 9000;
// How long a browser search with a certain match waits for catalogs that could
// only add rows. Echo needs one song, so it does not wait for them at all.
const BROWSER_PATIENCE_MS = 1200;
// A search gives Muzo this long, unless Echo asked and two other catalogs
// already confirm the song.
const MUZO_PATIENCE_MS = 2500;
// A slow catalog may hold back a found song, and then a merely likely one, this long.
export const FOUND_DEADLINE_MS = 4000;
export const LIKELY_DEADLINE_MS = 6000;
// JOOX is often down or refuses requests, so it gets little time and rests after an error.
const JOOX_GRACE_MS = 250;
const JOOX_PAUSE_MS = 10 * 60_000;
// Resolved CDN links are short-lived; /audio renews one that expires sooner.
const READY_STREAM_TTL_MS = 8 * 60_000;
// A copy without a playable stream goes to the end of the line for a while.
const FAILURE_TTL_MS = 5 * 60_000;
// How long a playback may wait for a search that is still running.
const LATE_SEARCH_MS = 8000;
const LATE_POLL_MS = 250;
const MAX_LATE_COPIES = 4;
// How long the known copies may stay silent before the late ones are tried too.
const LATE_COPIES_DELAY_MS = 1500;
// Catalog rows stay valid. Keeping them helps when a catalog refuses the next search.
const CATALOG_ROWS_TTL_MS = 7 * 24 * 60 * 60_000;
// The search often runs on another instance, which shares the copy it prepares.
// A playback looks for it at these moments; every look counts as a subrequest.
const READY_CHECKS_MS = [300, 700, 1100, 1600, 2200];
const ALL_SOURCES = ['muzo', 'kuwo', 'kugou', 'netease', 'joox'] as const;
type Source = typeof ALL_SOURCES[number];

export interface CatalogSearchOptions {
  useMuzo?: boolean;
  /** A shorter query, searched alongside the full one everywhere but on Muzo and JOOX. */
  alsoSearch?: string;
  /** Return as soon as there is enough, instead of giving other catalogs time to add rows. */
  hurry?: boolean;
  /** Called with the rows found so far each time a catalog answers. */
  onEarlyRows?: (tracks: QobuzTrack[]) => void;
  /** Lets the search return without the slower catalogs. */
  isEnough?: (tracks: QobuzTrack[], muzoIsLate: boolean, elapsedMs: number) => boolean;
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

type Copy = Omit<TrackPayload, 'fallbacks'>;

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
  private readonly recentFailures = new TtlCache<true>(FAILURE_TTL_MS);
  private readonly lateCopies = new TtlCache<Promise<Copy[]>>(READY_STREAM_TTL_MS);
  // A run that belongs to a finished request may never answer, so do not wait long for it.
  private readonly resolving = new SingleFlight<QobuzStream | null>(4000);
  private jooxPausedUntil = 0;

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
    const { useMuzo = true, alsoSearch, hurry = false, onEarlyRows, isEnough, onAllRows } = options;
    const sources = ALL_SOURCES.filter(source => useMuzo || source !== 'muzo');
    const startedAt = Date.now();
    const elapsed = () => Date.now() - startedAt;
    const until = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, Math.max(0, ms - elapsed())));
    const timings: Record<string, number> = {};
    const rows = new Map<string, QobuzTrack[]>();
    const failures = new Map<string, unknown>();
    const bare = (source: Source) => source + ':title';
    // Rows of the full query come first, whichever search answers first.
    const order = [...sources, ...sources.map(bare)];
    const collected = () => {
      const seen = new Set<string>();
      return order.flatMap(job => rows.get(job) ?? []).filter(track => {
        const payload = this.decodeTrack(track.upstreamId);
        const identity = payload ? payload.source + payload.id : track.upstreamId;
        return !seen.has(identity) && !!seen.add(identity);
      });
    };
    let finish: (enough: boolean) => void = () => undefined;
    const enough = new Promise<boolean>(resolve => { finish = resolve; });
    let settled = false;
    // A timer may fire a millisecond early by the clock, so it states the time it stands for.
    const evaluate = (due = 0) => {
      const now = Math.max(due, elapsed());
      if (settled || !isEnough || (!hurry && now < BROWSER_PATIENCE_MS)) return;
      const muzoPending = useMuzo && timings.muzo === undefined;
      const muzoIsLate = muzoPending && now >= MUZO_PATIENCE_MS;
      if (muzoPending && !muzoIsLate && !hurry) return;
      const found = collected();
      if (found.length && isEnough(found, muzoIsLate, now)) { settled = true; finish(true); }
    };
    const run = async (job: string, source: Source, search: () => Promise<QobuzTrack[]>) => {
      try { rows.set(job, (await search()).map(track => this.wrapTrack(track, source, []))); }
      catch (error) { failures.set(job, error); }
      timings[job] = elapsed();
      // Covers and other rows never make a failing check fail the search.
      try {
        // Playback is prepared as soon as any free catalog has the song.
        if (!settled && source !== 'muzo' && rows.get(job)?.length) onEarlyRows?.(collected());
        evaluate();
      } catch { /* The search ends once every catalog is done. */ }
    };

    const searches = new Map<string, Promise<void>>();
    for (const source of sources) if (source !== 'joox')
      searches.set(source, run(source, source, () => this.searchCatalog(source, query, quality, atmos)));
    if (alsoSearch) {
      for (const source of ['kuwo', 'kugou'] as const)
        searches.set(bare(source), run(bare(source), source, () => this.searchCatalog(source, alsoSearch, quality, atmos)));
      // A Worker request may hold six connections, so this one takes its turn. It runs
      // after an early answer too, because its rows are the reserve for the playback.
      searches.set(bare('netease'), searches.get('netease')!.then(() =>
        run(bare('netease'), 'netease', () => this.searchCatalog('netease', alsoSearch, quality, atmos))));
    }
    const main = Promise.all(searches.values());
    const joox = run('joox', 'joox', async () => {
      if (this.jooxPausedUntil > Date.now()) throw new Error('JOOX_PAUSED');
      try { return await this.joox.search(query, quality, atmos, main); }
      catch (error) { this.jooxPausedUntil = Date.now() + JOOX_PAUSE_MS; throw error; }
    });
    const all = Promise.all([main, joox]).then(() => {
      console.log(JSON.stringify({ level: 'info', code: 'SEARCH_TIMING', ms: elapsed(), providers: timings,
        rows: Object.fromEntries([...rows].map(([job, found]) => [job, found.length])) }));
      // A quota or outage at one provider is otherwise invisible in the logs.
      for (const [provider, reason] of failures) console.warn(JSON.stringify({ level: 'warn', code: 'PROVIDER_SEARCH_FAILED',
        provider, message: reason instanceof Error ? reason.message : String(reason) }));
    });
    keepAlive(all);

    if (isEnough) for (const ms of [BROWSER_PATIENCE_MS, MUZO_PATIENCE_MS, FOUND_DEADLINE_MS, LIKELY_DEADLINE_MS])
      until(ms).then(() => evaluate(ms)).catch(() => undefined);
    // JOOX matters only when nothing else has the song.
    const done = main.then(async () => {
      if (collected().length) await Promise.race([joox, new Promise(resolve => setTimeout(resolve, JOOX_GRACE_MS))]);
      else await joox;
      return false;
    });
    const early = await Promise.race([enough, done]);
    settled = true;
    if (early) {
      keepAlive(main.then(() => onAllRows?.(collected())));
      return collected();
    }
    if (sources.every(source => failures.has(source))) throw new Error('ALL_PROVIDERS_FAILED');
    return collected();
  }

  /** Rows of a search that worked before stand in for a catalog that refuses it now. */
  private async searchCatalog(source: Exclude<Source, 'joox'>, query: string, quality: Quality, atmos: string): Promise<QobuzTrack[]> {
    const key = 'rows:' + source + ':' + query.normalize('NFKC').toLowerCase();
    try {
      const rows = await this[source].search(query, quality, atmos);
      if (rows.length) writeShared(key, rows, CATALOG_ROWS_TTL_MS, true);
      return rows;
    } catch (error) {
      const known = await readShared<QobuzTrack[]>(key, true);
      if (!known?.length) throw error;
      console.log(JSON.stringify({ level: 'info', code: 'KNOWN_ROWS_USED', provider: source, message: error instanceof Error ? error.message : String(error) }));
      return known;
    }
  }

  /**
   * Attach verified same-recording alternatives from the other providers.
   * Comparison keys are computed once per track: doing it per pair is what
   * made large result sets exceed the Worker CPU limit.
   */
  linkFallbacks(tracks: QobuzTrack[], query = '', limit = tracks.length): QobuzTrack[] {
    const wantedVoices = creditedVoices(query);
    const recordings = tracks.map(track => {
      const payload = this.decodeTrack(track.upstreamId);
      return payload ? { payload, key: recordingKey(track, payload) } : null;
    });
    return tracks.slice(0, limit).map((track, index) => {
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
  prepare(trackId: string, started = new Set<string>()): void {
    const payload = this.decodeTrack(trackId);
    // One search calls this as rows come in. Asking for the same copy again, or for
    // one more song each time, only overloads the resolvers.
    const candidates = (payload ? freeCandidates(payload) : []).filter(candidate =>
      !started.has(streamKey(candidate)) && started.size < MAX_PREPARED && !!started.add(streamKey(candidate)));
    if (!candidates.length) return;
    // With another copy at hand, a Kugou that delivers nothing would only take connections.
    const others = [payload!, ...(payload!.fallbacks ?? [])].some(copy => copy.source !== 'kugou');
    keepAlive((async () => {
      const usable = others && candidates.some(isKugou) && await this.kugou.isResting() ? candidates.filter(copy => !isKugou(copy)) : candidates;
      if (usable.length) await this.firstStream(usable, 'LOSSLESS', 'auto', true);
    })());
  }

  /**
   * The search answered before every catalog did. Remember which song that was,
   * so that a playback whose sources all fail can still use the late copies.
   */
  expectMore(trackId: string, rest: Promise<string[]>): void {
    const payload = this.decodeTrack(trackId);
    if (!payload) return;
    const keys = [payload, ...(payload.fallbacks ?? [])].map(streamKey);
    const found = rest.then(ids => {
      const copies = new Map<string, Copy>();
      for (const id of ids) {
        const track = this.decodeTrack(id);
        const linked = track ? [track, ...(track.fallbacks ?? [])] : [];
        if (!linked.some(copy => keys.includes(streamKey(copy)))) continue;
        for (const { fallbacks: _nested, ...copy } of linked as TrackPayload[])
          if (!keys.includes(streamKey(copy))) copies.set(streamKey(copy), copy);
      }
      return [...copies.values()].slice(0, MAX_LATE_COPIES);
    });
    for (const key of keys) {
      this.lateCopies.set(key, found);
      // Another instance may serve the playback, so it is told to wait too.
      writeShared('late:' + key, { searching: true }, LATE_SEARCH_MS);
    }
    keepAlive(found.then(copies => {
      for (const key of keys) writeShared('late:' + key, { copies }, READY_STREAM_TTL_MS);
    }));
  }

  private async findLateCopies(copy: Copy): Promise<Copy[]> {
    const key = streamKey(copy);
    const pending = this.lateCopies.get(key);
    if (pending) return pending;
    for (let waited = 0; waited < LATE_SEARCH_MS; waited += LATE_POLL_MS) {
      const shared = await readShared<{ searching?: boolean; copies?: Copy[] }>('late:' + key);
      if (!shared?.searching) return shared?.copies ?? [];
      await new Promise(resolve => setTimeout(resolve, LATE_POLL_MS));
    }
    return [];
  }

  /** NetEase refuses many searches at random, so a song it has may be missing. Ask once more. */
  private async searchNeteaseAgain(copy: Copy, quality: Quality, atmos: string): Promise<Copy[]> {
    const names = splitArtists(copy.artist);
    const artist = names.find(name => !isSynthVoice(name)) ?? names[0];
    // Without a name, another artist's song of the same title could be taken for this one.
    if (!artist) return [];
    const wanted = recordingKey({ ...copy, upstreamId: copy.id }, copy);
    const rows = await this.searchCatalog('netease', coreTitle(copy.title) + ' ' + artist, quality, atmos);
    const found = rows.filter(row => sameRecording(wanted, recordingKey(row, row))).slice(0, 1);
    console.log(JSON.stringify({ level: 'info', code: 'NETEASE_SECOND_SEARCH', rows: rows.length, found: found.length }));
    return found.map(row => this.toPayload(row, 'netease'));
  }

  /** The first candidate that delivers a verified stream. Each is the same recording. */
  private async firstStream(listed: Array<Omit<TrackPayload, 'fallbacks'>>, quality: Quality, atmos: string, prepared = false): Promise<{ stream: QobuzStream; upstreamId: string } | null> {
    const startedAt = Date.now();
    const lossless = quality === 'LOSSLESS';
    const attempts: Array<{ source: string; ms: number; ok: boolean; ready?: boolean }> = [];
    const log = () => console.log(JSON.stringify({ level: 'info', code: 'STREAM_TIMING', prepared, ms: Date.now() - startedAt, attempts }));
    const candidates = [...listed], lastResort: Copy[] = [];
    if (lossless) {
      // A copy resolved during the search plays at once and saves a Muzo credit.
      const free = candidates.filter(candidate => candidate.source !== 'muzo');
      const ready = await Promise.all(free.map(candidate => this.readyStream(candidate)));
      const index = ready.findIndex(Boolean);
      if (index >= 0) {
        attempts.push({ source: free[index]!.source, ms: Date.now() - startedAt, ok: true, ready: true });
        log();
        return { stream: ready[index]!, upstreamId: this.encodePayload(free[index]!) };
      }
      // A copy that just failed is tried again only after the others.
      const failed = (candidate: Omit<TrackPayload, 'fallbacks'>) => Number(!!this.recentFailures.get(streamKey(candidate)));
      candidates.sort((a, b) => failed(a) - failed(b));
      // Kugou waits until everything else was tried while its resolvers deliver nothing.
      if (!prepared && candidates.some(isKugou) && !candidates.every(isKugou) && await this.kugou.isResting()) {
        lastResort.push(...candidates.filter(isKugou));
        candidates.splice(0, candidates.length, ...candidates.filter(copy => !isKugou(copy)));
      }
    }
    let next = 0, running = 0, finished = false, askedLate = false, lateDone = false;
    let hedge: ReturnType<typeof setTimeout> | undefined;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let readyChecks: Array<ReturnType<typeof setTimeout>> = [];

    return new Promise(resolve => {
      const finish = (result: { stream: QobuzStream; upstreamId: string } | null) => {
        if (finished) return;
        finished = true;
        clearTimeout(hedge);
        clearTimeout(deadline);
        for (const check of readyChecks) clearTimeout(check);
        log();
        resolve(result);
      };
      const runDry = () => {
        if (!lossless || prepared || lateDone) { if (!running) finish(null); return; }
        if (askedLate) return;
        askedLate = true;
        const first = candidates[0]!;
        this.findLateCopies(first).catch(() => []).then(async copies => {
          if (!finished && ![...candidates, ...copies].some(copy => copy.source === 'netease'))
            copies = [...copies, ...await this.searchNeteaseAgain(first, quality, atmos).catch(() => [])];
          if (finished) return;
          lateDone = true;
          const tried = new Set(candidates.map(streamKey));
          candidates.push(...[...copies, ...lastResort].filter(copy => !tried.has(streamKey(copy))));
          startNext();
        });
      };
      const startNext = () => {
        clearTimeout(hedge);
        const candidate = candidates[next];
        if (!candidate) return runDry();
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
        // lossless recordings compete, a few at a time to keep connections free.
        const following = candidates[next];
        if (lossless && running < MAX_COMPETING && following)
          hedge = setTimeout(startNext, prepared || this.resolving.has(streamKey(following)) ? 0
            : candidate.source === 'muzo' ? MUZO_HEAD_START_MS : HEDGE_DELAY_MS);
        // Nothing else is known, and what runs may hang until the deadline.
        else if (lossless && !prepared && !following && !askedLate) hedge = setTimeout(runDry, LATE_COPIES_DELAY_MS);
      };
      if (lossless && !prepared) {
        deadline = setTimeout(() => finish(null), PLAYBACK_DEADLINE_MS);
        const free = candidates.filter(candidate => candidate.source !== 'muzo').slice(0, MAX_COMPETING);
        readyChecks = READY_CHECKS_MS.map(ms => setTimeout(() => {
          for (const candidate of free) this.readyStream(candidate).then(stream => {
            if (!stream || finished) return;
            attempts.push({ source: candidate.source, ms: Date.now() - startedAt, ok: true, ready: true });
            finish({ stream, upstreamId: this.encodePayload(candidate) });
          }).catch(() => undefined);
        }, ms));
      }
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
      else this.recentFailures.set(key, true);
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


const isKugou = (copy: Copy) => copy.source === 'kugou';
const streamKey = (payload: Omit<TrackPayload, 'fallbacks'>) => 'stream:' + payload.source + ':' + payload.id;

/** The result itself and its same-recording fallbacks, as far as they cost no credits. */
function freeCandidates(payload: TrackPayload): Array<Omit<TrackPayload, 'fallbacks'>> {
  const { fallbacks = [], ...own } = payload;
  return [own, ...fallbacks].filter(candidate => candidate.source !== 'muzo').slice(0, MAX_COMPETING);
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

