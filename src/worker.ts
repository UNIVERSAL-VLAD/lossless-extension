import { loadConfig, type Environment } from "./config.js";
import { homePage } from "./home.js";
import { TtlCache } from "./cache.js";
import { AppError, badRequest, notFound } from "./errors.js";
import { normalizeTrack, streamResponse, upstreamIdFromPublicId } from "./normalize.js";
import { createSourceProvider } from "./providers/index.js";
import { MonochromeProvider } from "./providers/monochrome.js";
import { NeteaseProvider } from "./providers/netease.js";
import { PrimaryFallbackProvider } from "./providers/primary-fallback.js";
import { MuzoProvider } from "./providers/muzo.js";
import type { QobuzProvider, Quality, PublicTrack } from "./types.js";
import { parseFlacStreamInfo } from "./bitchord/flac.js";
import { parseByteRangeHeader, parseContentRangeHeader } from "./bitchord/range.js";
import { scoreTrackMatch } from "./bitchord/matching.js";
import { SourceHealthRegistry } from "./bitchord/health.js";

export interface Env extends Environment {}

type Handler = (query: URLSearchParams, params: string[], request: Request) => Promise<Response>;
interface Route { pattern: RegExp; handler: Handler; }

let cachedRoutes: Route[] | undefined;
const sourceHealth = new SourceHealthRegistry();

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
} as const;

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

  get(/^\/r\/health$/, async (params) => {
    const source = params.get("source")?.trim() || undefined;
    if (source && source.length > 40) throw badRequest("source must be 40 characters or fewer");
    return json({ sources: sourceHealth.snapshot(source) }, 200, { "Cache-Control": "no-store" });
  });


  // BitChord-derived, provider-independent diagnostics. Each utility has its own
  // letter route so these endpoints never register as audio providers.
  get(/^\/o\/inspect$/, async (params) => {
    const encoded = params.get("data") ?? "";
    if (!encoded || encoded.length > 12000) throw badRequest("data must be base64url FLAC header bytes (max 9 KB)");
    let bytes: Uint8Array;
    try {
      const base64 = encoded.replace(/-/g, "+").replace(/_/g, "/");
      const binary = atob(base64 + "=".repeat((4 - base64.length % 4) % 4));
      bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    } catch {
      throw badRequest("data must be valid base64url");
    }
    const totalBytes = Number(params.get("size") ?? 0);
    const duration = Number(params.get("duration") ?? 0);
    if (!Number.isFinite(totalBytes) || totalBytes < 0 || !Number.isFinite(duration) || duration < 0)
      throw badRequest("size and duration must be non-negative numbers");
    const info = parseFlacStreamInfo(bytes, totalBytes, duration);
    return json({ valid: Boolean(info), info }, info ? 200 : 422, { "Cache-Control": "no-store" });
  });

  get(/^\/p\/range$/, async (params) => {
    const size = Number(params.get("size"));
    if (!Number.isSafeInteger(size) || size <= 0) throw badRequest("size must be a positive integer");
    return json({
      range: parseByteRangeHeader(params.get("range"), size),
      contentRange: parseContentRangeHeader(params.get("contentRange")),
    }, 200, { "Cache-Control": "no-store" });
  });

  get(/^\/q\/score$/, async (params) => {
    const candidateTitle = params.get("candidateTitle") ?? "";
    const targetTitle = params.get("title") ?? "";
    const targetArtist = params.get("artist") ?? "";
    const query = params.get("q") ?? "";
    if (!candidateTitle.trim()) throw badRequest("candidateTitle is required");
    if ([candidateTitle, targetTitle, targetArtist, query].some((value) => value.length > 300))
      throw badRequest("text parameters must be 300 characters or fewer");
    const score = scoreTrackMatch({
      title: candidateTitle,
      artist: params.get("candidateArtist") ?? "",
      album: params.get("album") ?? "",
    }, { title: targetTitle, artist: targetArtist, query });
    return json({ score }, 200, { "Cache-Control": "no-store" });
  });


  // Independent browser test pages; addon roots remain JSON manifests.
  const providerWebPage = (prefix: string, name: string) => homePage
    .replace("xhr('/search?", `xhr('${prefix}/search?`)
    .replace("xhr('/stream/", `xhr('${prefix}/stream/`)
    .replace("six providers racing for the best result.", `Search and stream music from ${name}.`)
    .replace("<title>Echo Music · Lossless</title>", `<title>Echo Music · ${name} FLAC</title>`);
  const neteaseWebPage = providerWebPage("/g", "NetEase");
  const arcodWebPage = providerWebPage("/h", "ArcoD");
  const jooxWebPage = providerWebPage("/m", "JOOX")
    .replaceAll("t.audioQuality || t.format || 'FLAC'", "t.audioQuality || t.format || 'CHECK ON PLAY'");
  const muzoWebPage = providerWebPage("/n", "Muzo Data");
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
    get(new RegExp("^" + prefix + "/manifest\\.json$"), async () => json({
      ...manifest,
      resources: ["search", "stream"],
      allowDownloads: 0,
      settings: [{ key: "quality", type: "select", default: "lossless", options: [
        { label: "Lossless", value: "lossless" }, { label: "High", value: "high" }, { label: "Low", value: "low" },
      ] }],
    }, 200, { "Cache-Control": "public, max-age=3600, s-maxage=86400" }));

    get(new RegExp("^" + prefix + "/search$"), async (params) => {
      const query = params.get("q")?.trim();
      if (!query) throw badRequest("q is required");
      const quality = parseQuality(params.get("quality") ?? undefined);
      const atmos = params.get("atmos") ?? "auto";
      const key = query + "\\u0000" + quality + "\\u0000" + atmos;
      const cached = searchCache.get(key);
      if (cached) return json({ tracks: cached }, 200, { "Cache-Control": "public, max-age=30, s-maxage=300, stale-while-revalidate=600" });
      const searchStartedAt = Date.now();
      try {
        const foundTracks = await provider.search(query, quality, atmos);
        sourceHealth.record(prefix || "root", Date.now() - searchStartedAt, true, 200, "search");
        const tracks = foundTracks.flatMap(track => {
          try { return [normalizeTrack(track, config.idSecret)]; } catch { return []; }
        });
        searchCache.set(key, tracks);
        return json({ tracks }, 200, { "Cache-Control": "public, max-age=30, s-maxage=300, stale-while-revalidate=600" });
      } catch (error) {
        const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 502;
        sourceHealth.record(prefix || "root", Date.now() - searchStartedAt, false, status, "search");
        const stale = searchCache.getStale(key);
        if (stale) return json({ tracks: stale, stale: true }, 200, { "Cache-Control": "public, max-age=10, s-maxage=30, stale-while-revalidate=120" });
        throw error;
      }
    });

    if (provider instanceof NeteaseProvider) {
      get(new RegExp("^" + prefix + "/debug/stream/([^/]+)$"), async (params, [rawId]) => {
        const id = decodeURIComponent(rawId ?? "");
        // Accept raw numeric NetEase IDs for direct diagnostics, while preserving
        // signature validation for the public IDs returned by the search endpoint.
        const isNumericNetEaseId = /^\d{1,20}$/.test(id);
        if (!isNumericNetEaseId && !/^qobuz_[A-Za-z0-9_-]{10,2048}$/.test(id))
          throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "debug_stream_id" });
        const upstreamId = isNumericNetEaseId ? id : upstreamIdFromPublicId(id, config.idSecret);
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
      if (!/^qobuz_[A-Za-z0-9_-]{10,2048}$/.test(id)) throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "stream_id" });
      const upstreamId = upstreamIdFromPublicId(id, config.idSecret);
      if (!upstreamId) throw new AppError(404, "Track ID signature is invalid or expired", true, "TRACK_ID_SIGNATURE_INVALID", { stage: "stream_id" });
      const streamStartedAt = Date.now();
      let stream;
      try {
        stream = await provider.getStream(upstreamId, quality, atmos);
        sourceHealth.record(prefix || "root", Date.now() - streamStartedAt, Boolean(stream), stream ? 200 : 404, "stream");
      } catch (error) {
        const status = typeof (error as { status?: unknown })?.status === "number" ? (error as { status: number }).status : 502;
        sourceHealth.record(prefix || "root", Date.now() - streamStartedAt, false, status, "stream");
        throw error;
      }
      if (!stream) throw notFound("track not available");
      try {
        const rendition = streamResponse(stream, quality);
        if (provider instanceof MuzoProvider || (provider instanceof PrimaryFallbackProvider && provider.isMuzoTrack(upstreamId))) {
          const audioUrl = new URL(prefix + "/audio/" + encodeURIComponent(id), request.url);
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

          const audioUrl = new URL(prefix + "/audio/" + encodeURIComponent(id), request.url);
          audioUrl.searchParams.set("quality", quality.toLowerCase());
          return json({ ...rendition, url: audioUrl.toString() });
        }
        return json(rendition);
      } catch {
        throw new AppError(502, "Provider returned a stream that cannot be played", true, "STREAM_RENDITION_INVALID", { stage: "stream_validation" });
      }
    });

    if (provider instanceof MuzoProvider || provider instanceof PrimaryFallbackProvider) {
      get(new RegExp("^" + prefix + "/audio/([^/]+)$"), async (_params, [rawId], request) => {
        const id = decodeURIComponent(rawId ?? "");
        if (!/^qobuz_[A-Za-z0-9_-]{10,2048}$/.test(id))
          throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "muzo_audio_id" });
        const upstreamId = upstreamIdFromPublicId(id, config.idSecret);
        if (!upstreamId || !(provider instanceof MuzoProvider ? upstreamId.startsWith("muzo:") : provider.isMuzoTrack(upstreamId)))
          throw new AppError(404, "Track ID signature is invalid or expired", true, "TRACK_ID_SIGNATURE_INVALID", { stage: "muzo_audio_id" });
        if (provider instanceof MuzoProvider) return provider.fetchAudio(upstreamId, request);
        return provider.fetchMuzoAudio(upstreamId, request);
      });
    }

    if (provider instanceof MonochromeProvider || provider instanceof PrimaryFallbackProvider) {
      if (provider instanceof MonochromeProvider && !(provider instanceof PrimaryFallbackProvider)) {
      // Read-only diagnostic: probe two tiny byte ranges and never expose the signed upstream URL.
      get(new RegExp("^" + prefix + "/debug/monochrome/([^/]+)$"), async (_params, [rawId]) => {
        const id = decodeURIComponent(rawId ?? "");
        if (!/^qobuz_[A-Za-z0-9_-]{10,2048}$/.test(id))
          throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "debug_audio_id" });
        const upstreamId = upstreamIdFromPublicId(id, config.idSecret);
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
        if (!/^qobuz_[A-Za-z0-9_-]{10,2048}$/.test(id))
          throw new AppError(404, "Track ID format is invalid", true, "TRACK_ID_INVALID", { stage: "audio_id" });
        const upstreamId = upstreamIdFromPublicId(id, config.idSecret);
        if (!upstreamId)
          throw new AppError(404, "Track ID signature is invalid or expired", true, "TRACK_ID_SIGNATURE_INVALID", { stage: "audio_id" });

        // Muzo audio is verified during /stream. Avoid probing it again for every Range request.
        if (provider instanceof PrimaryFallbackProvider && provider.isMuzoTrack(upstreamId))
          return provider.fetchMuzoAudio(upstreamId, request);

        const quality = parseQuality(params.get("quality") ?? undefined);
        const stream = await provider.getStream(upstreamId, quality, "auto");
        if (!stream) throw notFound("track not available");
        const sourceUrl = new URL(stream.url);
        const configuredHost = new URL(config.monochromeBaseUrl ?? "https://tracks.monochrome.st").hostname;
        const isMonochromeHost = sourceUrl.hostname === configuredHost;
        const isNetEaseCdn = sourceUrl.hostname === "music.126.net" || sourceUrl.hostname.endsWith(".music.126.net");
        if (sourceUrl.protocol !== "https:" || (!isMonochromeHost && !(provider instanceof PrimaryFallbackProvider && isNetEaseCdn)))
          throw new AppError(502, "Provider returned an unexpected audio host", true, "AUDIO_HOST_INVALID", { stage: "audio_proxy" });

        const headers = new Headers();
        const range = request.headers.get("Range");
        if (range) headers.set("Range", range);
        const upstreamResponse = await fetch(sourceUrl, { method: request.method, headers, redirect: "follow" });
        if (!upstreamResponse.ok && upstreamResponse.status !== 206)
          return json({ error: "Monochrome audio request failed", upstreamStatus: upstreamResponse.status }, 502);

        const responseHeaders = new Headers({
          "Content-Type": stream.format === "mp3" ? "audio/mpeg" : "audio/flac",
          "X-Content-Type-Options": "nosniff",
          "Accept-Ranges": upstreamResponse.headers.get("Accept-Ranges") ?? "bytes",
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Expose-Headers": "Accept-Ranges, Content-Length, Content-Range",
          "Content-Disposition": "inline",
          "Cache-Control": "public, max-age=300",
        });
        for (const name of ["Content-Length", "Content-Range", "ETag", "Last-Modified"])
          if (upstreamResponse.headers.has(name))
            responseHeaders.set(name, upstreamResponse.headers.get(name)!);
        return new Response(request.method === "HEAD" ? null : upstreamResponse.body, {
          status: upstreamResponse.status,
          headers: responseHeaders,
        });
      });
    }
  };

  // ArcoD is primary on the unprefixed addon, followed by Muzo, NetEase, JOOX, and Monochrome.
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
  return routes;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "GET" && request.method !== "HEAD")
      return json({ error: "method not allowed" }, 405, { Allow: "GET, HEAD" });
    try {
      const config = loadConfig(env);
      const url = new URL(request.url);
      cachedRoutes ??= createRoutes(config);
      for (const route of cachedRoutes) {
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
  },
};
