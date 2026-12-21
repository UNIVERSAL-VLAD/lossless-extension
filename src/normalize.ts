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
 * Japanese, Chinese, and Korean searches are especially prone to unrelated
 * transliterated/English results from broad catalog endpoints. For these
 * queries, only keep tracks whose title or artist actually contains the query.
 * This is shared by the root search and every isolated letter route.
 */
export function filterRelevantSearchResults<T extends { title: string; artist?: string }>(
  query: string,
  tracks: T[],
): T[] {
  // Apply strict relevance filtering only when the query contains at least
  // one non-Latin writing-system token. This covers Japanese, Chinese,
  // Korean, Cyrillic, Arabic, Greek, Devanagari, Thai, and other scripts.
  // Latin annotations such as "(Distress)" are intentionally ignored.
  const tokens = query.normalize("NFKC").match(/[\\p{L}\\p{N}]+/gu) ?? [];
  const nativeTokens = tokens.filter(token => /[^\\p{Script=Latin}\\p{M}\\p{N}]/u.test(token));
  if (!nativeTokens.length) return tracks;

  const normalizedQuery = normalizeSearchText(nativeTokens.join(""));
  if (!normalizedQuery) return tracks;

  const matches = tracks.filter(track =>
    normalizeSearchText(track.title).includes(normalizedQuery) ||
    normalizeSearchText(track.artist ?? "").includes(normalizedQuery),
  );
  return matches.sort((a, b) => {
    const titleA = normalizeSearchText(a.title);
    const titleB = normalizeSearchText(b.title);
    const score = (title: string) => title === normalizedQuery ? 0 : title.startsWith(normalizedQuery) ? 1 : 2;
    return score(titleA) - score(titleB);
  });
}

function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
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
