import { createHmac, timingSafeEqual } from "node:crypto";
import { creditedVoices, voicesConflict } from "./romanize.js";
import type { PublicTrack, QobuzStream, QobuzTrack, Quality } from "./types.js";

// Only catches damaged IDs. An ID names a catalog track and never a URL, so this
// value does not have to be secret; /audio links are signed with a private key.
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

/** Case-, width- and separator-insensitive key. Only Latin letters lose their accents. */
export function normalizeTrackText(value: string): string {
  return value.normalize("NFKC").toLowerCase().normalize("NFD")
    .replace(/(?<=\p{Script=Latin})\p{M}/gu, "")
    .normalize("NFC")
    .replace(/[^\p{L}\p{N}]/gu, "");
}

// The prolonged sound mark (ー) belongs to no single script in Unicode, so it
// has to be listed explicitly or "チェリーポップ" is cut down to "チェリ".
const NATIVE_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NATIVE_WORD = /[\p{L}\p{N}\p{M}・]*[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}][\p{L}\p{N}\p{M}・]*/u;
// Bracketed performer credits. Echo localizes the label ("cu" is Romanian for "with").
const CREDIT = /[(（\[【]\s*(?:feat|ft|featuring|with|w\/|cu)(?:\.|\s)[^)）\]】]*[)）\]】]/giu;
const VERSION = /\b(?:remix|mix|live|cover|covered|karaoke|instrumental|inst|off vocal|acoustic|piano|orchestral|nightcore|slowed|sped up|speed up|reverb|tribute|edit|demo|remaster(?:ed)?|ver|version)\b|リミックス|カラオケ|カバー|歌ってみた|弾いてみた|ライブ|ピアノ|伴奏|翻唱|现场|現場/iu;

/** Remixes, covers, live and similar versions, judged by the title alone. */
export function isAlternateVersion(title: string): boolean {
  return VERSION.test(title.normalize("NFKC"));
}

function words(value: string): string[] {
  return (value.normalize("NFKC").replace(/['’‘`]/gu, "").match(/[\p{L}\p{N}\p{M}]+/gu) ?? [])
    .map(normalizeTrackText).filter(Boolean);
}

/** Title without performer credits, and without a translation appended to a native-script title. */
export function coreTitle(title: string): string {
  const text = title.normalize("NFKC").replace(CREDIT, " ").replace(/\s+/gu, " ").trim();
  const translated = /^(.+?)(?:\s+[-–—|/]\s+(.+)|\s*[(\[【]([^)\]】]+)[)\]】])$/u.exec(text);
  if (translated) {
    const annotation = translated[2] ?? translated[3] ?? "";
    if (NATIVE_CHAR.test(translated[1]!) && !NATIVE_CHAR.test(annotation) && !VERSION.test(annotation))
      return translated[1]!.trim();
  }
  return text || title;
}

/** True when needle appears in haystack as consecutive whole words. */
function hasPhrase(haystack: string[], needle: string[]): boolean {
  const target = needle.join("");
  if (!target) return false;
  for (let start = 0; start < haystack.length; start++) {
    let joined = "";
    for (let end = start; end < haystack.length && joined.length < target.length; end++) joined += haystack[end];
    if (joined === target) return true;
  }
  return false;
}

/** The first native-script word of a query, which Echo uses for the original title. */
function nativeTitleOf(query: string): string | undefined {
  const text = query.normalize("NFKC");
  return text.replace(/[(\[【][^)\]】]*[)\]】]/gu, " ").match(NATIVE_WORD)?.[0] ?? text.match(NATIVE_WORD)?.[0];
}

/** Ranks at or above this mean "this is the requested title", not merely a similar one. */
const STRONG_MATCH = 4;

function rankSearchResults<T extends { title: string; artist?: string }>(query: string, tracks: T[]) {
  const native = nativeTitleOf(query);
  const primary = native ? normalizeTrackText(native) : "";
  const allWords = words(query);
  const queryWords = primary ? allWords : words(query.normalize("NFKC").replace(CREDIT, " "));
  const wantsVersion = VERSION.test(query.normalize("NFKC"));
  const wantedVoices = creditedVoices(query);

  const ranked = tracks.map((track, index) => {
    const fullTitle = words(track.title);
    const title = words(coreTitle(track.title));
    const artistWords = words(track.artist ?? "");
    const artistMatches = (track.artist ?? "").split(/[,;、/&+]/u).some(name => hasPhrase(allWords, words(name)));
    const known = new Set([...fullTitle, ...artistWords]);
    const coverage = queryWords.length ? queryWords.filter(word => known.has(word)).length / queryWords.length : 0;
    let rank = 0;
    if (primary) {
      const key = title.join("");
      if (key === primary) rank = 5;
      else if (key.includes(primary) && hasPhrase(allWords, title)) rank = 5;
      else if (NATIVE_CHAR.test(key) && artistMatches && hasPhrase(allWords, title)) rank = 4;
      else if (key.startsWith(primary)) rank = 3;
      else if (fullTitle.join("").includes(primary)) rank = 2;
      else if (artistWords.join("").includes(primary)) rank = 1;
    } else if (queryWords.length) {
      const titleEvidence = queryWords.some(word => fullTitle.includes(word) && !artistWords.includes(word));
      if (coverage >= 0.5 && hasPhrase(queryWords, title)) rank = artistMatches || coverage === 1 ? 5 : 4;
      else if (hasPhrase(fullTitle, queryWords)) rank = 3;
      else if (coverage >= 0.5 && titleEvidence) rank = 2;
      else if (hasPhrase(artistWords, queryWords)) rank = 1;
    }
    const otherVersion = !wantsVersion && VERSION.test(track.title.normalize("NFKC"));
    const otherVoice = voicesConflict(wantedVoices, creditedVoices(track.title, track.artist));
    return { track, index, rank, artistMatches, coverage, otherVersion, otherVoice };
  }).filter(item => item.rank > 0);

  const best = Math.max(0, ...ranked.map(item => item.rank));
  return ranked
    // Artist-only hits are useful only for artist searches, and loose word
    // overlap only while nothing carries both the requested title and artist.
    .filter(item => item.rank > 1 || best === 1)
    .filter(item => primary || best < 5 || item.rank > 2)
    .sort((a, b) => b.rank - a.rank || Number(b.artistMatches) - Number(a.artistMatches) ||
      Number(a.otherVersion) - Number(b.otherVersion) || Number(a.otherVoice) - Number(b.otherVoice) ||
      // Covers often repeat the translated title that Echo appends, so for a
      // native title that overlap says nothing about being the original.
      (primary ? 0 : b.coverage - a.coverage) || a.index - b.index);
}

/**
 * Keep the tracks that answer a query, best match first. Ties keep provider
 * order, so the ranking never depends on which provider responded first.
 */
export function filterRelevantSearchResults<T extends { title: string; artist?: string }>(
  query: string,
  tracks: T[],
): T[] {
  return rankSearchResults(query, tracks).map(item => item.track);
}

/** Whether the requested title itself was found, so no broader query is needed. */
export function hasStrongSearchMatch(query: string, tracks: Array<{ title: string; artist?: string }>): boolean {
  return rankSearchResults(query, tracks).some(item => item.rank >= STRONG_MATCH);
}

/**
 * Whether the best track is certainly the requested song: every word of the
 * query is its title or artist. Native-script queries never qualify, because
 * confirming their names takes the rows of every catalog.
 */
export function hasCompleteMatch(query: string, tracks: Array<{ title: string; artist?: string }>): boolean {
  const best = hasNativeScript(query) ? undefined : rankSearchResults(query, tracks)[0];
  return !!best && best.rank === 5 && best.artistMatches && best.coverage === 1 && !best.otherVersion;
}

/** The requested title by the requested artist, though the query may hold other words too. */
export function hasLikelyMatch(query: string, tracks: Array<{ title: string; artist?: string }>): boolean {
  const best = hasNativeScript(query) ? undefined : rankSearchResults(query, tracks)[0];
  return !!best && best.rank >= STRONG_MATCH && best.artistMatches && !best.otherVersion;
}

export function hasNativeScript(value: string): boolean {
  return NATIVE_CHAR.test(value.normalize("NFKC"));
}

/**
 * Queries to try in order. Echo sends "<title> <artist>", often with a
 * translated title or a romanized artist that no catalog knows.
 */
export function searchQueryVariants(query: string): string[] {
  const original = query.normalize("NFKC").replace(/\s+/gu, " ").trim();
  if (!original) return [];
  const variants = [original];
  const native = nativeTitleOf(original);
  const separator = /\s+[-–—|]\s+/u.exec(original);
  const titleSide = separator ? original.slice(0, separator.index).replace(CREDIT, " ").replace(/\s+/gu, " ").trim() : "";
  if (native) {
    // Never broaden a native title into its Latin annotation.
    variants.push(native);
    if (NATIVE_CHAR.test(titleSide)) variants.push(titleSide);
  } else {
    const plain = original.replace(CREDIT, " ").replace(/\s+/gu, " ").trim();
    if (plain) variants.push(plain);
    const parts = plain.split(" ");
    for (const count of [1, 2, 3]) if (parts.length > count) variants.push(parts.slice(0, -count).join(" "));
  }
  return [...new Set(variants)].slice(0, 5);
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
