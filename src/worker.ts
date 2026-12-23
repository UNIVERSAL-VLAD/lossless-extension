import { createHmac } from "node:crypto";
import { loadConfig, type Environment } from "./config.js";
import { homePage } from "./home.js";
import { TtlCache } from "./cache.js";
import { runInRequest, type ExecutionContextLike } from "./request-context.js";
import { readShared, writeShared } from "./shared-cache.js";
import { SingleFlight } from "./single-flight.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { filterRelevantSearchResults, hasCompleteMatch, hasLikelyMatch, hasNativeScript, hasStrongSearchMatch, normalizeTrack, publicId, searchQueryVariants, searchTrackIdentity, streamResponse, upstreamIdFromPublicId } from "./normalize.js";
import { withRequestedMetadata } from "./requested-metadata.js";
import { createSourceProvider } from "./providers/index.js";
import { MonochromeProvider } from "./providers/monochrome.js";
import { NeteaseProvider } from "./providers/netease.js";
import { PrimaryFallbackProvider } from "./providers/primary-fallback.js";
import { MuzoProvider } from "./providers/muzo.js";
import { KuwoProvider } from "./providers/kuwo.js";
import { KugouProvider } from "./providers/kugou.js";
import type { QobuzProvider, QobuzStream, QobuzTrack, Quality, PublicTrack } from "./types.js";

export interface Env extends Environment {}
type VersionMetadata = { id?: string };

// Players keep requesting ranges for as long as the song plays or stays paused.
const AUDIO_TICKET_TTL_MS = 2 * 60 * 60_000;
const MAX_ROOT_RESULTS = 10;
const SHARED_SEARCH_TTL_MS = 60 * 60_000;

function createAudioTicket(url: string, format: string, trackId: string, secret: string): string {
  const payload = Buffer.from(JSON.stringify({ url, format, trackId, expiresAt: Date.now() + AUDIO_TICKET_TTL_MS })).toString("base64url");
  const signature = requireHmac(payload, secret);
  return payload + "." + signature;
}

function readAudioTicket(ticket: string | null, trackId: string, secret: string): { url: string; format: string } | undefined {
  if (!ticket) return undefined;
  const [payload, signature, extra] = ticket.split(".");
  if (!payload || !signature || extra !== undefined) return undefined;
  const expected = requireHmac(payload, secret);
  const a = Buffer.from(signature);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeStringEqual(a, b)) return undefined;
  try {
    const data = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { url?: unknown; format?: unknown; trackId?: unknown; expiresAt?: unknown };
    if (data.trackId !== trackId || typeof data.expiresAt !== "number" || data.expiresAt < Date.now() ||
        typeof data.url !== "string") return undefined;
    const url = new URL(data.url);
    return url.protocol === "https:" && isPublicHttpsAudioUrl(url)
      ? { url: url.toString(), format: typeof data.format === "string" ? data.format : "flac" } : undefined;
  } catch { return undefined; }
}

function requireHmac(payload: string, secret: string): string {
  return createHmac("sha256", secret || "lossless-extension-kuwo-audio-v1")
    .update(payload).digest("base64url").slice(0, 32);
}

function timingSafeStringEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}


type Handler = (query: URLSearchParams, params: string[], request: Request) => Promise<Response>;
interface Route { pattern: RegExp; handler: Handler; }

let cachedRoutes: { key: string; routes: Route[] } | undefined;

const manifests = {
  root: { id: "com.echomusic.lossless", name: "Lossless", version: "1.0.0" },
  qobuzdl: { id: "com.EchoMusic.qobuz.qobuzdl", name: "Qobuz-DL", version: "1.0.0" },
  lastbabe: { id: "com.EchoMusic.qobuz.lastbabe", name: "LastBabe", version: "1.0.0" },
  monochrome: { id: "com.EchoMusic.qobuz.monochrome", name: "Monochrome Lossless", version: "1.0.0" },
  deezer: { id: "com.EchoMusic.qobuz.deezer", name: "Deezer", version: "1.0.0" },
  eljohnzc: { id: "com.EchoMusic.qobuz.eljohnzc", name: "Eljohnzc", version: "1.0.0" },
  instable: { id: "com.EchoMusic.qobuz.instable", name: "Instable", version: "1.0.0" },
  netease: { id: "com.EchoMusic.qobuz.netease", name: "NetEase", version: "1.0.0" },
  arcod: { id: "com.EchoMusic.qobuz.arcod", name: "ArcoD", version: "1.0.0" },
  soundfean: { id: "com.EchoMusic.qobuz.soundfean", name: "Soundfean", version: "1.0.0" },
  audius: { id: "com.EchoMusic.qobuz.audius", name: "Audius Original FLAC", version: "1.0.0" },
  archive: { id: "com.EchoMusic.qobuz.archive", name: "Internet Archive FLAC", version: "1.0.0" },
  jamendo: { id: "com.EchoMusic.qobuz.jamendo", name: "Jamendo FLAC", version: "1.0.0" },
  joox: { id: "com.EchoMusic.qobuz.joox", name: "JOOX FLAC", version: "1.0.0" },
  muzo: { id: "com.EchoMusic.qobuz.muzo", name: "Muzo Data FLAC", version: "1.0.0" },
  kuwo: { id: "com.EchoMusic.qobuz.kuwo", name: "Kuwo FLAC", version: "1.0.0" },
  kugou: { id: "com.EchoMusic.qobuz.kugou", name: "Kugou FLAC", version: "1.0.0" },
} as const;

function isPublicHttpsAudioUrl(url: URL): boolean {
  let host = url.hostname.toLowerCase();
  while (host.endsWith(".")) host = host.slice(0, -1);
  const ipv4 = host.split(".");
  const isIpv4 = ipv4.length === 4 && ipv4.every(part => /^\d{1,3}$/.test(part) && Number(part) <= 255);
  return url.protocol === "https:" && host.includes(".") && host !== "localhost" &&
    !host.endsWith(".localhost") && !host.endsWith(".local") && !host.endsWith(".internal") &&
    !isIpv4 && !host.includes(":");
}

function json(body: unknown, status = 200, headers: HeadersInit = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", ...Object.fromEntries(new Headers(headers)) },
  });
}

function parseQuality(value?: string): Quality {
  const normalized = (value ?? "LOSSLESS").toUpperCase();
  if (normalized === "LOSSLESS" || normalized === "HIGH" || normalized === "LOW") return normalized;
  throw badRequest("quality must be LOSSLESS, HIGH, or LOW");
}

function createRoutes(config: ReturnType<typeof loadConfig>): Route[] {
  const routes: Route[] = [];
  const get = (pattern: RegExp, handler: Handler) => routes.push({ pattern, handler });

  get(/^\/$/, async () => new Response(homePage, { headers: { "Content-Type": "text/html; charset=utf-8" } }));
  get(/^\/health$/, async () => json({ ok: true }));

  // Independent browser test pages; addon roots remain JSON manifests.
  const providerWebPage = (prefix: string, name: string) => homePage
    .replace("xhr('/search?", `xhr('${prefix}/search?`)
    .replace("xhr('/stream/", `xhr('${prefix}/stream/`)
    .replace("Search five music catalogs at once. Results come from Muzo, Kuwo, Kugou, NetEase, and JOOX; each track is streamed by the provider that found it.", `Search and stream music from ${name}.`)
    .replace("<title>Echo Music · Lossless</title>", `<title>Echo Music · ${name} FLAC</title>`);
  const neteaseWebPage = providerWebPage("/g", "NetEase");
  const arcodWebPage = providerWebPage("/h", "ArcoD");
  const jooxWebPage = providerWebPage("/m", "JOOX")
    .replaceAll("t.audioQuality || t.format || 'FLAC'", "t.audioQuality || t.format || 'CHECK ON PLAY'");
  const muzoWebPage = providerWebPage("/n", "Muzo Data");
  const kuwoWebPage = providerWebPage("/s", "Kuwo");
  const kugouWebPage = providerWebPage("/t", "Kugou");
  get(/^\/g\/web\/?$/, async () => new Response(neteaseWebPage, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  }));
  get(/^\/h\/web\/?$/, async () => new Response(arcodWebPage, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  }));
  get(/^\/m\/web\/?$/, async () => new Response(jooxWebPage, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  }));
  get(/^\/n\/web\/?$/, async () => new Response(muzoWebPage, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  }));
  get(/^\/s\/web\/?$/, async () => new Response(kuwoWebPage, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  }));
  get(/^\/t\/web\/?$/, async () => new Response(kugouWebPage, {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  }));

  const registerAddon = (prefix: string, provider: QobuzProvider, manifest: { id: string; name: string; version: string }) => {
    // Opening /g directly should show the NetEase addon manifest.
    get(new RegExp("^" + prefix + "/?$"), async () => json({
      ...manifest,
      resources: ["search", "stream"],
      allowDownloads: 0,
      settings: [{ key: "quality", type: "select", default: "lossless", options: [
        { label: "Lossless", value: "lossless" }, { label: "High", value: "high" }, { label: "Low", value: "low" },
      ] }],
    }, 200, { "Cache-Control": "public, max-age=3600, s-maxage=86400" }));
    const searchCache = new TtlCache<PublicTrack[]>(config.cacheTtlMs);
    const searches = new SingleFlight<PublicTrack[]>();
    const playbacks = new SingleFlight<{ stream: QobuzStream; upstreamId: string } | null>();
    get(new RegExp("^" + prefix + "/manifest\\.json$"), async () => json({
      ...manifest,
      resources: ["search", "stream"],
      allowDownloads: 0,
      settings: [{ key: "quality", type: "select", default: "lossless", options: [
        { label: "Lossless", value: "lossless" }, { label: "High", value: "high" }, { label: "Low", value: "low" },
      ] }],
    }, 200, { "Cache-Control": "public, max-age=3600, s-maxage=86400" }));

    get(new RegExp("^" + prefix + "/search$"), async (params, _path, request) => {
      const query = params.get("q")?.trim();
      if (!query) throw badRequest("q is required");
      const quality = parseQuality(params.get("quality") ?? undefined);
      const atmos = params.get("atmos") ?? "auto";
      const key = query + "\\u0000" + quality + "\\u0000" + atmos;
      // Echo asks for the stream right after a search, often after a pause of
      // seconds. Browser searches usually play nothing, so they prepare nothing.
      const prepare = (id: string | undefined) => {
        const upstreamId = id && upstreamIdFromPublicId(id);
        if (upstreamId && provider instanceof PrimaryFallbackProvider && quality === "LOSSLESS" &&
            /okhttp/i.test(request.headers.get("User-Agent") ?? "")) provider.prepare(upstreamId);
      };
      const cached = searchCache.get(key);
      if (cached) prepare(cached[0]?.id);
      if (cached) return json({ tracks: cached }, 200, { "Cache-Control": "no-store" });
      const sharedKey = "search\u0000" + prefix + "\u0000" + key;
      const findTracks = async (): Promise<PublicTrack[]> => {
        const shared = await readShared<PublicTrack[]>(sharedKey);
        if (shared?.length) {
          searchCache.set(key, shared);
          return shared;
        }
        // Keep catalog search independent from playback resolution. A
        // temporary resolver outage must not remove a valid catalog result;
        // /stream reports playback availability when Echo actually requests it.
        // Browser and Echo both use this handler, so they always see the same
        // tracks in the same order. Variants run one at a time and stop as soon
        // as the requested title itself is found.
        const publish = (rows: QobuzTrack[]): PublicTrack[] => {
          let relevant = filterRelevantSearchResults(query, rows);
          if (provider instanceof PrimaryFallbackProvider)
            relevant = provider.linkFallbacks(withRequestedMetadata(query, relevant)).slice(0, MAX_ROOT_RESULTS);
          return relevant.flatMap(track => {
            try { return [normalizeTrack(track)]; } catch { return []; }
          });
        };
        const remember = (tracks: PublicTrack[]) => {
          if (!tracks.length) return;
          searchCache.set(key, tracks);
          // A list without Muzo or without any alternative may come from an
          // outage, so it is retried as soon as it was before.
          const complete = tracks.some(track => track.provider === "Muzo") && tracks.some(track => track.provider !== "Muzo");
          writeShared(sharedKey, tracks, provider instanceof PrimaryFallbackProvider && complete ? SHARED_SEARCH_TTL_MS : config.cacheTtlMs);
        };
        let partial = false;
        const seen = new Set<string>();
        const found: QobuzTrack[] = [];
        let failure: unknown;
        let answered = false;
        const variants = searchQueryVariants(query).slice(0, 3);
        let bareTitle: Promise<QobuzTrack[]> | undefined;
        const onEarlyRows = (rows: QobuzTrack[]) => {
          if (hasStrongSearchMatch(query, rows)) { prepare(publish(rows)[0]?.id); return; }
          // Catalogs often know a Japanese song only without the translation Echo
          // adds, so its bare title does not wait for the slowest catalog. Kuwo and
          // Kugou are done here, which keeps the open connections within the limit.
          if (bareTitle || !hasNativeScript(query) || !variants[1] || !(provider instanceof PrimaryFallbackProvider)) return;
          bareTitle = provider.searchCatalogs(variants[1], quality, atmos, { useMuzo: false, onEarlyRows });
          bareTitle.catch(() => undefined);
        };
        for (const [round, variant] of variants.entries()) {
          try {
            const batch = round === 1 && bareTitle ? await bareTitle : provider instanceof PrimaryFallbackProvider
              ? // Muzo has a small daily quota, so only the full query is sent to it.
              await provider.searchCatalogs(variant, quality, atmos, {
                useMuzo: round === 0,
                onEarlyRows,
                // Two catalogs must agree on the song before slower ones are
                // skipped, unless Muzo has used up all the time it gets.
                isEnough: (rows, muzoIsLate) => partial = round === 0 && (muzoIsLate ? hasLikelyMatch(query, rows) : hasCompleteMatch(query, rows) &&
                  provider.hasFallback(upstreamIdFromPublicId(publish(rows)[0]?.id ?? "") ?? "")),
                onAllRows: rows => remember(publish(rows)),
              })
              : await provider.search(variant, quality, atmos);
            answered = true;
            for (const track of batch) {
              const identity = searchTrackIdentity(track);
              if (seen.has(identity)) continue;
              seen.add(identity);
              found.push(track);
            }
          } catch (error) { failure = error; break; }
          if (hasStrongSearchMatch(query, found)) break;
        }
        if (!answered) throw failure;
        const tracks = publish(found);
        // The rest of a partial list is remembered once every catalog is done.
        if (!partial) remember(tracks);
        return tracks;
      };
      try {
        const tracks = await searches.run(key, findTracks);
        prepare(tracks[0]?.id);
        return json({ tracks }, 200, { "Cache-Control": "no-store" });
      } catch (error) {
        const stale = searchCache.getStale(key);
        if (stale) return json({ tracks: stale, stale: true }, 200, { "Cache-Control": "no-store" });
        throw error;
      }
    });

    if (provider instanceof NeteaseProvider) {
      get(new RegExp("^" + prefix + "/debug/stream/([^/]+)$"), async (params, [rawId]) => {
        const id = decodeURIComponent(rawId ?? "");
        // Accept raw numeric NetEase IDs for direct diagnostics, while preserving
        // signature validation for the public IDs returned by the search endpoint.
        const isNumericNetEaseId = /^\d{1,20}$/.test(id);
        if (!isNumericNetEaseId && !/^qobuz_[A-Za-z0-9_-]{10,8192}$/.test(id))
          throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "debug_stream_id" });
        const upstreamId = isNumericNetEaseId ? id : upstreamIdFromPublicId(id);
        if (!upstreamId)
          throw new AppError(404, "Track ID signature is invalid or expired", true, "TRACK_ID_SIGNATURE_INVALID", { stage: "debug_stream_id" });
        const quality = parseQuality(params.get("quality") ?? undefined);
        return json(await provider.diagnoseStream(upstreamId, quality), 200, { "Cache-Control": "no-store" });
      });
    }

    get(new RegExp("^" + prefix + "/stream/([^/]+)$"), async (params, [rawId], request) => {
      const quality = parseQuality(params.get("quality") ?? undefined);
      const atmos = params.get("atmos") ?? "auto";
      const id = decodeURIComponent(rawId ?? "");
      if (!/^qobuz_[A-Za-z0-9_-]{10,8192}$/.test(id)) throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "stream_id" });
      const upstreamId = upstreamIdFromPublicId(id);
      if (!upstreamId) throw new AppError(404, "Track ID signature is invalid or expired", true, "TRACK_ID_SIGNATURE_INVALID", { stage: "stream_id" });
      let stream: QobuzStream | null;
      let playbackUpstreamId = upstreamId;
      if (provider instanceof PrimaryFallbackProvider) {
        // Play the selected row's own source first. Its fallbacks are limited to
        // the same recording on another provider (see sameRecording).
        const resolved = await playbacks.run([upstreamId, quality, atmos].join("\u0000"),
          () => provider.getStreamWithFallback(upstreamId, quality, atmos));
        if (!resolved) throw notFound("selected search result is not playable");
        stream = resolved.stream;
        playbackUpstreamId = resolved.upstreamId;
      } else {
        stream = await provider.getStream(upstreamId, quality, atmos);
        if (!stream) throw notFound("track not available");
      }
      const playbackId = playbackUpstreamId === upstreamId
        ? id
        : publicId({ upstreamId: playbackUpstreamId, title: "playback fallback" });
      try {
        const rendition = streamResponse(stream, quality);
        if (provider instanceof MuzoProvider || provider instanceof KuwoProvider || provider instanceof KugouProvider ||
            provider instanceof PrimaryFallbackProvider) {
          const audioUrl = new URL(prefix + "/audio/" + encodeURIComponent(playbackId), request.url);
          // Root search results are indexed once by /search. Keep the exact candidate
          // selected for this result through /audio instead of resolving the composite
          // provider list a second time. Muzo retains its authenticated provider proxy.
          const needsResolvedUrlTicket =
            provider instanceof KuwoProvider || provider instanceof KugouProvider ||
            provider instanceof PrimaryFallbackProvider;
          if (needsResolvedUrlTicket) {
            audioUrl.searchParams.set("ticket", createAudioTicket(
              rendition.url,
              rendition.format ?? "flac",
              playbackId,
              config.qobuzIdSecret ?? "lossless-extension-track-id-v1",
            ));
          }
          if (quality !== "LOSSLESS") audioUrl.searchParams.set("quality", quality.toLowerCase());
          return json({ ...rendition, url: audioUrl.toString() });
        }
        if (provider instanceof MonochromeProvider) {
          const streamHost = new URL(rendition.url).hostname.toLowerCase();
          const monochromeHost = new URL(config.monochromeBaseUrl ?? "https://tracks.monochrome.st").hostname.toLowerCase();
          const isNetEaseCdn = streamHost === "music.126.net" || streamHost.endsWith(".music.126.net");

          // ArcoD and Monochrome streams are returned directly. NetEase keeps
          // the range-safe Worker proxy used by its CDN.
          if (streamHost === monochromeHost || !(provider instanceof PrimaryFallbackProvider) || !isNetEaseCdn)
            return json(rendition);

          // Preserve the exact provider candidate selected by /stream. The original
          // search ID may contain failed providers and must not be resolved again by /audio.
          const audioUrl = new URL(prefix + "/audio/" + encodeURIComponent(playbackId), request.url);
          audioUrl.searchParams.set("ticket", createAudioTicket(
            rendition.url,
            rendition.format ?? "flac",
            playbackId,
            config.qobuzIdSecret ?? "lossless-extension-track-id-v1",
          ));
          return json({ ...rendition, url: audioUrl.toString() });
        }
        return json(rendition);
      } catch {
        throw new AppError(502, "Provider returned a stream that cannot be played", true, "STREAM_RENDITION_INVALID", { stage: "stream_validation" });
      }
    });

    if (provider instanceof MuzoProvider) {
      // The isolated Muzo addon can use its authenticated audio proxy directly.
      get(new RegExp("^" + prefix + "/audio/([^/]+)$"), async (_params, [rawId], request) => {
        const id = decodeURIComponent(rawId ?? "");
        if (!/^qobuz_[A-Za-z0-9_-]{10,8192}$/.test(id))
          throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "muzo_audio_id" });
        const upstreamId = upstreamIdFromPublicId(id);
        if (!upstreamId || !upstreamId.startsWith("muzo:"))
          throw new AppError(404, "Track ID signature is invalid or expired", true, "TRACK_ID_SIGNATURE_INVALID", { stage: "muzo_audio_id" });
        return provider.fetchAudio(upstreamId, request);
      });
    }

    if (provider instanceof MonochromeProvider || provider instanceof PrimaryFallbackProvider || provider instanceof KuwoProvider || provider instanceof KugouProvider) {
      if (provider instanceof MonochromeProvider && !(provider instanceof PrimaryFallbackProvider)) {
      // Read-only diagnostic: probe two tiny byte ranges and never expose the signed upstream URL.
      get(new RegExp("^" + prefix + "/debug/monochrome/([^/]+)$"), async (_params, [rawId]) => {
        const id = decodeURIComponent(rawId ?? "");
        if (!/^qobuz_[A-Za-z0-9_-]{10,8192}$/.test(id))
          throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "debug_audio_id" });
        const upstreamId = upstreamIdFromPublicId(id);
        if (!upstreamId)
          throw new AppError(404, "Track ID signature is invalid or expired", true, "TRACK_ID_SIGNATURE_INVALID", { stage: "debug_audio_id" });

        const stream = await provider.getStream(upstreamId, "LOSSLESS", "auto");
        if (!stream) throw notFound("track not available");
        const sourceUrl = new URL(stream.url);
        const configuredHost = new URL(config.monochromeBaseUrl ?? "https://tracks.monochrome.st").hostname;
        if (sourceUrl.protocol !== "https:" || sourceUrl.hostname !== configuredHost)
          throw new AppError(502, "Monochrome returned an unexpected audio host", true, "AUDIO_HOST_INVALID", { stage: "debug_audio_probe" });

        const probe = async (range: string, targetBytes: number) => {
          const controller = new AbortController();
          const startedAt = Date.now();
          let firstByteMs: number | null = null;
          let bytesReceived = 0;
          const timeout = setTimeout(() => controller.abort(), 20000);
          try {
            const response = await fetch(sourceUrl, {
              headers: { Range: range },
              redirect: "follow",
              signal: controller.signal,
            });
            const headers = response.headers;
            const headersElapsedMs = Date.now() - startedAt;
            if (response.body) {
              const reader = response.body.getReader();
              try {
                while (bytesReceived < targetBytes) {
                  const part = await reader.read();
                  if (part.done) break;
                  if (firstByteMs === null) firstByteMs = Date.now() - startedAt;
                  bytesReceived += part.value.byteLength;
                }
              } finally {
                await reader.cancel().catch(() => undefined);
              }
            }
            return {
              requestedRange: range,
              targetBytes,
              status: response.status,
              headersElapsedMs,
              firstByteMs,
              elapsedMs: Date.now() - startedAt,
              bytesReceived,
              bytesPerSecond: bytesReceived > 0
                ? Math.round(bytesReceived / Math.max((Date.now() - startedAt) / 1000, 0.001))
                : 0,
              finalHost: response.url ? new URL(response.url).hostname : null,
              contentType: headers.get("Content-Type"),
              contentLength: headers.get("Content-Length"),
              contentRange: headers.get("Content-Range"),
              acceptRanges: headers.get("Accept-Ranges"),
            };
          } catch (error) {
            return {
              requestedRange: range,
              targetBytes,
              status: null,
              headersElapsedMs: null,
              firstByteMs,
              elapsedMs: Date.now() - startedAt,
              bytesReceived,
              bytesPerSecond: 0,
              error: error instanceof Error ? error.name : "UnknownError",
              message: error instanceof Error ? error.message : "Probe failed",
              timedOut: controller.signal.aborted,
            };
          } finally {
            clearTimeout(timeout);
          }
        };

        // Run sequentially to reduce the chance of triggering upstream rate limits.
        const smallProbe = await probe("bytes=0-262143", 256 * 1024);
        await new Promise((resolve) => setTimeout(resolve, 750));
        const largeProbe = await probe("bytes=0-1048575", 1024 * 1024);
        const probes = [smallProbe, largeProbe];
        return json({ ok: true, probes }, 200, { "Cache-Control": "no-store" });
      });

      }

      get(new RegExp("^" + prefix + "/audio/([^/]+)$"), async (params, [rawId], request) => {
        const id = decodeURIComponent(rawId ?? "");
        if (!/^qobuz_[A-Za-z0-9_-]{10,8192}$/.test(id))
          throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "audio_id" });
        const upstreamId = upstreamIdFromPublicId(id);
        if (!upstreamId)
          throw new AppError(404, "Track ID signature is invalid or expired", true, "TRACK_ID_SIGNATURE_INVALID", { stage: "audio_id" });

        // Muzo re-resolves the same track itself when the ticket's URL has expired.
        if (provider instanceof PrimaryFallbackProvider && provider.isMuzoTrack(upstreamId)) {
          const resolvedUrl = readAudioTicket(
            params.get("ticket"), id, config.qobuzIdSecret ?? "lossless-extension-track-id-v1",
          );
          return provider.fetchMuzoAudio(upstreamId, request, resolvedUrl?.url);
        }

        const quality = parseQuality(params.get("quality") ?? undefined);
        const isKuwoTrack = provider instanceof KuwoProvider ||
          (provider instanceof PrimaryFallbackProvider && provider.isKuwoTrack(upstreamId));
        const isKugouTrack = provider instanceof KugouProvider ||
          (provider instanceof PrimaryFallbackProvider && provider.isKugouTrack(upstreamId));
        const isKuwoOrKugou = isKuwoTrack || isKugouTrack;
        const isPrimaryResolvedTrack = provider instanceof PrimaryFallbackProvider && !provider.isMuzoTrack(upstreamId);
        const usesResolvedUrlTicket = isKuwoOrKugou || isPrimaryResolvedTrack;
        const ticket = usesResolvedUrlTicket
          ? readAudioTicket(params.get("ticket"), id, (config.qobuzIdSecret ?? "lossless-extension-track-id-v1"))
          : undefined;
        // Use the exact URL resolved by /stream for every non-Muzo root candidate
        // and for isolated Kuwo/Kugou. Never re-run provider selection in /audio.
        const resolveAgain = async (): Promise<QobuzStream | null> => provider instanceof PrimaryFallbackProvider
          ? (await provider.getSelectedStream(upstreamId, quality, "auto"))?.stream ?? null
          : provider.getStream(upstreamId, quality, "auto");
        const openStream = async (stream: QobuzStream): Promise<Response> => {
          const sourceUrl = new URL(stream.url);
          const configuredHost = new URL(config.monochromeBaseUrl ?? "https://tracks.monochrome.st").hostname;
          const isMonochromeHost = sourceUrl.hostname === configuredHost;
          const isNetEaseCdn = sourceUrl.hostname === "music.126.net" || sourceUrl.hostname.endsWith(".music.126.net");
          const isPrimaryKuwo = provider instanceof PrimaryFallbackProvider && provider.isKuwoTrack(upstreamId);
          const isPrimaryKugou = provider instanceof PrimaryFallbackProvider && provider.isKugouTrack(upstreamId);
          const isAllowedKuwoOrKugou = provider instanceof KuwoProvider || provider instanceof KugouProvider || isPrimaryKuwo || isPrimaryKugou;
          const isAllowedResolvedPrimaryUrl = provider instanceof PrimaryFallbackProvider && isPublicHttpsAudioUrl(sourceUrl);
          if (sourceUrl.protocol !== "https:" || (!isMonochromeHost && !(provider instanceof PrimaryFallbackProvider && isNetEaseCdn) &&
              !(isAllowedKuwoOrKugou && isPublicHttpsAudioUrl(sourceUrl)) && !isAllowedResolvedPrimaryUrl))
            throw new AppError(502, "Provider returned an unexpected audio host", true, "AUDIO_HOST_INVALID", { stage: "audio_proxy" });

          const headers = new Headers({ "Accept-Encoding": "identity" });
          const range = request.headers.get("Range");
          if (range) headers.set("Range", range);
          if (provider instanceof KuwoProvider || provider instanceof KugouProvider || isPrimaryKuwo || isPrimaryKugou) {
            headers.set("User-Agent", "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36");
            if (provider instanceof KugouProvider || isPrimaryKugou) {
              headers.set("Referer", "https://www.kugou.com/");
              headers.set("Origin", "https://www.kugou.com");
            }
          }
          const upstreamResponse = await fetch(sourceUrl, { method: request.method, headers, redirect: "follow" });
          if ((provider instanceof KuwoProvider || provider instanceof KugouProvider || isPrimaryKuwo || isPrimaryKugou) &&
              upstreamResponse.url && !isPublicHttpsAudioUrl(new URL(upstreamResponse.url))) {
            await upstreamResponse.body?.cancel();
            throw new AppError(502, "Provider redirected to an unsafe audio host", true, "AUDIO_REDIRECT_INVALID", { stage: "audio_proxy" });
          }
          return upstreamResponse;
        };
        let stream: QobuzStream | null = ticket ?? await resolveAgain();
        if (!stream) throw notFound("track not available");
        let upstreamResponse = await openStream(stream);
        if (ticket && [401, 403, 404, 410].includes(upstreamResponse.status)) {
          // The signed CDN URL expired: renew it for the same track and provider.
          await upstreamResponse.body?.cancel();
          stream = await resolveAgain();
          if (!stream) throw notFound("track not available");
          upstreamResponse = await openStream(stream);
        }
        if (upstreamResponse.status === 416) {
          // The player holds parts of another copy of this song. Echo recovers
          // from a real 416 at once, but only retries a 502 until it gives up.
          await upstreamResponse.body?.cancel();
          const contentRange = upstreamResponse.headers.get("Content-Range");
          return new Response(null, { status: 416, headers: {
            "Accept-Ranges": "bytes", "Cache-Control": "private, no-store", "Access-Control-Allow-Origin": "*",
            ...(contentRange ? { "Content-Range": contentRange } : {}),
          } });
        }
        if (!upstreamResponse.ok) {
          await upstreamResponse.body?.cancel();
          console.warn(JSON.stringify({ level: "warn", code: "AUDIO_UPSTREAM_FAILED", status: upstreamResponse.status, host: new URL(stream.url).hostname }));
          return json({ error: "Provider audio request failed", upstreamStatus: upstreamResponse.status }, 502);
        }

        const upstreamType = upstreamResponse.headers.get("Content-Type");
        const fallbackType = stream.format === "mp3" ? "audio/mpeg" :
          stream.format === "aac" ? "audio/aac" : stream.format === "m4a" ? "audio/mp4" : "audio/flac";
        // Every root candidate reaches this path only after its provider has
        // verified the actual FLAC stream (signature/codec, and STREAMINFO where
        // applicable). CDN mirrors can still mislabel those bytes as audio/mpeg.
        // Echo trusts MIME types and we send nosniff, so preserve the verified
        // codec instead of forwarding a stale CDN label and triggering Opus fallback.
        const isVerifiedPrimaryFlac = stream.format?.toLowerCase() === "flac" &&
          (isPrimaryResolvedTrack || isKuwoOrKugou);
        const responseContentType = isVerifiedPrimaryFlac
          ? "audio/flac"
          : upstreamType?.toLowerCase().startsWith("audio/") ? upstreamType : fallbackType;
        const responseHeaders = new Headers({
          "Content-Type": responseContentType,
          "X-Content-Type-Options": "nosniff",
          "Accept-Ranges": upstreamResponse.headers.get("Accept-Ranges") ?? "bytes",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range",
          "Content-Disposition": "inline",
          // Do not cache partial byte-range responses; players may request different ranges.
          "Cache-Control": "private, no-store",
        });
        for (const name of ["Content-Length", "Content-Range", "ETag", "Last-Modified"])
          if (upstreamResponse.headers.has(name) &&
              !(name === "Content-Length" && upstreamResponse.headers.has("Content-Encoding")))
            responseHeaders.set(name, upstreamResponse.headers.get(name)!);
        return new Response(request.method === "HEAD" ? null : upstreamResponse.body, {
          status: upstreamResponse.status,
          headers: responseHeaders,
        });
      });
    }
  };

  // The unprefixed addon combines Muzo, Kuwo, Kugou, NetEase, and JOOX.
  registerAddon("", new PrimaryFallbackProvider(config), manifests.root);
  registerAddon("/a", createSourceProvider(config, "qobuzdl"), manifests.qobuzdl);
  registerAddon("/b", createSourceProvider(config, "lastbabe"), manifests.lastbabe);
  registerAddon("/c", createSourceProvider(config, "monochrome"), manifests.monochrome);
  registerAddon("/d", createSourceProvider(config, "deezer"), manifests.deezer);
  registerAddon("/e", createSourceProvider(config, "eljohnzc"), manifests.eljohnzc);
  registerAddon("/f", createSourceProvider(config, "instable"), manifests.instable);
  registerAddon("/g", createSourceProvider(config, "netease"), manifests.netease);
  registerAddon("/h", createSourceProvider(config, "arcod"), manifests.arcod);
  registerAddon("/i", createSourceProvider(config, "qobuzmirror"), manifests.soundfean);
  registerAddon("/j", createSourceProvider(config, "audius"), manifests.audius);
  registerAddon("/k", createSourceProvider(config, "archive"), manifests.archive);
  registerAddon("/l", createSourceProvider(config, "jamendo"), manifests.jamendo);
  registerAddon("/m", createSourceProvider(config, "joox"), manifests.joox);
  registerAddon("/n", createSourceProvider(config, "muzo"), manifests.muzo);
  registerAddon("/s", createSourceProvider(config, "kuwo"), manifests.kuwo);
  registerAddon("/t", createSourceProvider(config, "kugou"), manifests.kugou);
  return routes;
}

export default {
  async fetch(request: Request, env: Env, execution?: ExecutionContextLike): Promise<Response> {
    const version = (env.CF_VERSION_METADATA as VersionMetadata | undefined)?.id ?? "local";
    return runInRequest({ origin: new URL(request.url).origin, version, execution }, () => handleRequest(request, env));
  },
};

async function handleRequest(request: Request, env: Env): Promise<Response> {
  if (request.method !== "GET" && request.method !== "HEAD")
    return json({ error: "method not allowed" }, 405, { Allow: "GET, HEAD" });
  try {
    const config = loadConfig(env);
    const url = new URL(request.url);
    const key = JSON.stringify(config);
    if (cachedRoutes?.key !== key) cachedRoutes = { key, routes: createRoutes(config) };
    for (const route of cachedRoutes.routes) {
      const match = route.pattern.exec(url.pathname);
      if (match) {
        const response = await route.handler(url.searchParams, match.slice(1), request);
        return request.method === "HEAD" ? new Response(null, { status: response.status, statusText: response.statusText, headers: response.headers }) : response;
      }
    }
    const requestId = crypto.randomUUID();
    console.error(JSON.stringify({
      level: "error", requestId, code: "ROUTE_NOT_FOUND",
      method: request.method, path: url.pathname,
    }));
    return json({
      error: "No Worker route matches this request",
      code: "ROUTE_NOT_FOUND",
      requestId,
      details: { method: request.method, path: url.pathname },
    }, 404, { "X-Request-ID": requestId, "Cache-Control": "no-store" });
  } catch (error) {
    if (error instanceof AppError) {
      const requestId = crypto.randomUUID();
      console.error(JSON.stringify({ level: "error", requestId, code: error.code, status: error.statusCode, message: error.message, details: error.details }));
      return json({ error: error.message, code: error.code, requestId, ...(error.details ? { details: error.details } : {}) },
        error.statusCode, { "X-Request-ID": requestId, "Cache-Control": "no-store" });
    }
    const candidate = error as { statusCode?: unknown; status?: unknown };
    const status = typeof candidate?.statusCode === "number" ? candidate.statusCode :
      typeof candidate?.status === "number" ? candidate.status : 500;
    console.error(JSON.stringify({ level: "error", msg: error instanceof Error ? error.message : String(error) }));
    return json({ error: status >= 500 ? "upstream service unavailable" : "request failed" }, status);
  }
}
