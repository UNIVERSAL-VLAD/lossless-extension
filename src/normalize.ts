import { createHmac, timingSafeEqual } from "node:crypto";
import type { PublicTrack, QobuzStream, QobuzTrack, Quality } from "./types.js";

const DEFAULT_ID_SECRET = "lossless-extension-track-id-v1";

export function publicId(
  track: QobuzTrack,
  secret = DEFAULT_ID_SECRET,
): string {
  const encoded = Buffer.from(track.upstreamId, "utf8").toString("base64url");
  const signature = sign(encoded, secret);
  return `qobuz_${encoded}_${signature}`;
}

export function upstreamIdFromPublicId(
  id: string,
  secret = DEFAULT_ID_SECRET,
): string | undefined {
  const match = /^qobuz_([A-Za-z0-9_-]+)_([A-Za-z0-9_-]{16})$/.exec(id);
  if (!match) return undefined;
  const [encoded, supplied] = [match[1], match[2]];
  const expected = sign(encoded, secret);
  const a = Buffer.from(supplied);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return undefined;
  try {
    const upstreamId = Buffer.from(encoded, "base64url").toString("utf8");
    return upstreamId.trim() || undefined;
  } catch {
    return undefined;
  }
}

export function normalizeTrack(
  track: QobuzTrack,
  secret?: string,
): PublicTrack {
  if (!track.upstreamId.trim() || !track.title.trim())
    throw new Error("provider returned an unusable track");
  return {
    id: publicId(track, secret),
    provider: providerFromUpstreamId(track.upstreamId),
    title: track.title.trim(),
    artist: track.artist?.trim() || undefined,
    album: track.album?.trim() || undefined,
    duration:
      Number.isFinite(track.duration) && (track.duration as number) >= 0
        ? track.duration
        : undefined,
    isrc: track.isrc?.trim() || undefined,
    artworkURL: absoluteUrl(track.artworkURL),
    format: track.format?.toLowerCase(),
    audioQuality: track.audioQuality?.trim(),
    audioModes: track.audioModes,
    atmos: track.atmos,
  };
}

/**
 * For queries containing non-Latin scripts, remove broad-catalog results
 * that do not contain the native-script query. Latin annotations in mixed
 * queries (for example "遭難 (Distress)") are ignored for relevance.
 */
export function filterRelevantSearchResults<T extends { title: string; artist?: string }>(
  query: string,
  tracks: T[],
): T[] {
  const tokens = query.normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
  const nativeTokens = tokens.filter(token => /[^\p{Script=Latin}\p{M}\p{N}]/u.test(token));
  if (nativeTokens.length === 0) return tracks;

  const normalizedTokens = nativeTokens.map(normalizeSearchText).filter(Boolean);
  if (normalizedTokens.length === 0) return tracks;

  const matches = tracks.filter(track => {
    const title = normalizeSearchText(track.title);
    const artist = normalizeSearchText(track.artist ?? "");
    // Every native token must occur in the title or artist. This handles
    // mixed-script titles without requiring Latin transliterations to match.
    return normalizedTokens.every(token => title.includes(token) || artist.includes(token));
  });

  // Exact native-title matches first, then title matches, then artist matches.
  return matches.sort((a, b) => {
    const score = (track: T) => {
      const title = normalizeSearchText(track.title);
      const artist = normalizeSearchText(track.artist ?? "");
      const exact = normalizedTokens.every(token => title === token);
      const titleMatch = normalizedTokens.every(token => title.includes(token));
      const artistMatch = normalizedTokens.every(token => artist.includes(token));
      return exact ? 0 : titleMatch ? 1 : artistMatch ? 2 : 3;
    };
    return score(a) - score(b);
  });
}

function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** Echo may store native and translated titles for the same recording on different devices. */
export function searchQueryVariants(query: string): string[] {
  const original = query.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (!original) return [];
  const nativeTokens = original.match(/[^\p{Script=Latin}\p{M}\p{N}\s]/gu) ?? [];
  if (nativeTokens.length === 0) return [original];
  const variants: string[] = [original];
  const separator = /\s+[-–—|]\s+/u;
  const split = separator.exec(original);
  const titleSide = split ? original.slice(0, split.index) : original;
  const base = titleSide.replace(/[（(\[【][^）)\]】]*[）)\]】]/gu, " ").replace(/\s+/gu, " ").trim();
  if (base && base !== original) variants.push(base);
  const annotations = [...original.matchAll(/[（(\[【]([^）)\]】]+)[）)\]】]/gu)]
    .map(match => (match[1] ?? "").replace(/^\s*(?:feat(?:uring)?\.?|ft\.?|with|cu)\s*/iu, "").trim())
    .filter(Boolean);
  const extras = [...annotations];
  if (split) {
    const suffix = original.slice(split.index + split[0].length).replace(/[（(\[【][^）)\]】]*[）)\]】]/gu, " ").trim();
    if (suffix && /[^\p{Script=Latin}\p{M}\p{N}\s]/u.test(suffix)) extras.push(suffix);
  }
  const combined = [base, ...extras].filter(Boolean).join(" ").replace(/\s+/gu, " ").trim();
  if (combined && combined !== original && !variants.includes(combined)) variants.push(combined);
  for (const extra of extras) if (/[^\p{Script=Latin}\p{M}\p{N}\s]/u.test(extra) && !variants.includes(extra)) variants.push(extra);
  return [...new Set(variants)].slice(0, 4);
}

function hasNativeScript(value: string): boolean {\n  const tokens = value.match(/[\\p{L}\\p{N}]+/gu) ?? [];\n  return tokens.some(token => /[^\\p{Script=Latin}\\p{M}\\p{N}]/u.test(token));\n}\n\n/** Stable identity across root payloads whose fallback lists may differ. */
export function searchTrackIdentity(track: { upstreamId: string }): string {
  if (track.upstreamId.startsWith("primary1_")) {
    try {
      const payload = JSON.parse(Buffer.from(track.upstreamId.slice(9), "base64url").toString("utf8")) as { source?: unknown; id?: unknown };
      if (typeof payload.source === "string" && typeof payload.id === "string") return `${payload.source}:${payload.id}`;
    } catch { /* Fall back to the opaque upstream ID. */ }
  }
  return track.upstreamId;
}
export function streamResponse(
  stream: QobuzStream,
  requested: Quality,
): QobuzStream {
  if (!/^https:\/\//i.test(stream.url) || stream.encrypted === true)
    throw new Error("stream is not an openable HTTPS rendition");
  try {
    const host = new URL(stream.url).hostname.toLowerCase();
  } catch (e) {
    if (e instanceof Error && e.message.includes("unavailable")) throw e;
    throw new Error("invalid stream URL");
  }
  if (stream.manifest && !["none", "hls", "dash"].includes(stream.manifest))
    throw new Error("unsupported manifest type");
  return {
    ...stream,
    format: stream.format?.toLowerCase(),
    quality: stream.quality ?? requested,
  };
}

function sign(encoded: string, secret: string): string {
  return createHmac("sha256", secret || DEFAULT_ID_SECRET)
    .update(encoded)
    .digest("base64url")
    .slice(0, 16);
}

function absoluteUrl(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}


function providerFromUpstreamId(upstreamId: string): string | undefined {
  if (!upstreamId.startsWith("primary1_")) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(upstreamId.slice(9), "base64url").toString("utf8")) as { source?: unknown };
    const labels: Record<string, string> = {
      muzo: "Muzo",
      kuwo: "Kuwo",
      kugou: "Kugou",
      netease: "NetEase",
      joox: "JOOX",
    };
    return typeof payload.source === "string" ? labels[payload.source] : undefined;
  } catch {
    return undefined;
  }
}
