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
  const nativeTitle = query.normalize("NFKC").match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u)?.[0];
  const primary = normalizeSearchText(nativeTitle ?? tokens[0] ?? "");
  const normalizedTokens = (tokens.length ? tokens : [query]).map(normalizeSearchText).filter(Boolean);
  if (!primary && normalizedTokens.length === 0) return tracks;
  const ranked = tracks.map((track, index) => {
    const title = normalizeSearchText(track.title);
    const artist = normalizeSearchText(track.artist ?? "");
    const titleMatches = primary && title.includes(primary);
    const artistMatches = normalizedTokens.some(token => artist.includes(token));
    const matchedTokens = normalizedTokens.filter(token => title.includes(token) || artist.includes(token)).length;
    const titleRank = !titleMatches ? 0 : title === primary ? 4 : title.startsWith(primary) ? 3 : 2;
    return { track, index, titleRank, matchedTokens, artistMatches };
  });
  const hasTitleMatch = ranked.some(item => item.titleRank > 0);
  return ranked
    .filter(item => item.titleRank > 0 || (!hasTitleMatch && item.artistMatches))
    .sort((a, b) => b.titleRank - a.titleRank || b.matchedTokens - a.matchedTokens || a.index - b.index)
    .map(item => item.track);
}
function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
}

/** Echo may store native and translated titles for the same recording on different devices. */
export function searchQueryVariants(query: string): string[] {
  const original = query.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (!original) return [];
  const variants: string[] = [original];
  const separator = /\s+[-–—|]\s+/u;
  const split = separator.exec(original);
  if (split) {
    const titleSide = original.slice(0, split.index).replace(/[（(\[【][^）)\]】]*[）)\]】]/gu, " ").replace(/\s+/gu, " ").trim();
    if (titleSide && titleSide !== original) variants.push(titleSide);
  }
  // Native-script title fragments are the most useful fallback for mixed
  // Japanese/romanized Echo metadata, so try them before broad token trimming.
  if (hasNativeScript(original)) {
    const firstNative = original.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/u)?.[0];
    if (firstNative && !variants.includes(firstNative)) variants.push(firstNative);
  }
  // Echo appends artist, album, or translated-title metadata to the song title.
  // Try progressively shorter leading phrases; the result filter verifies them.
  const tokens = original.match(/[\p{L}\p{N}]+/gu) ?? [];
  const trimCounts = [...new Set([1, 2, 3, tokens.length - 1])].filter(count => count > 0 && count < tokens.length);
  for (const count of trimCounts) {
    const candidate = tokens.slice(0, -count).join(" ").trim();
    if (candidate && !variants.includes(candidate)) variants.push(candidate);
  }
  return [...new Set(variants)].slice(0, 5);
}
function hasNativeScript(value: string): boolean {
  const tokens = value.match(/[\p{L}\p{N}]+/gu) ?? [];
  return tokens.some(token => /[^\p{Script=Latin}\p{M}\p{N}]/u.test(token));
}

/** Stable identity across root payloads whose fallback lists may differ. */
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
