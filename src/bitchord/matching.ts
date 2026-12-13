/**
 * Generic title/artist relevance scoring adapted from the matching approach in
 * Unknown2077/bitchord-flac-addon. Upstream: GPL-3.0-only.
 * Local implementation is deliberately compact and keeps provider data separate.
 */
export interface MatchCandidate {
  title?: string;
  artist?: string;
  album?: string;
}

function normalize(value: string | undefined): string {
  return String(value ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\((?:feat\.?|ft\.?|with)\b[^)]*\)/gi, " ")
    .replace(/\[(?:feat\.?|ft\.?|with)\b[^\]]*\]/gi, " ")
    .replace(/\b(feat\.?|ft\.?|official|audio|video|remaster(?:ed)?|deluxe|version)\b/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

function tokens(value: string): string[] {
  return value.split(" ").filter((part) => part.length > 1);
}

function artistScore(actual: string, expected: string): number {
  if (!actual || !expected) return 0;
  const compactActual = actual.replace(/\s/g, "");
  const compactExpected = expected.replace(/\s/g, "");
  if (actual === expected || (compactExpected.length >= 4 && compactActual === compactExpected)) return 40;
  if (actual.includes(expected) || expected.includes(actual) || (compactExpected.length >= 4 && compactActual.includes(compactExpected))) return 28;
  const expectedTokens = tokens(expected);
  if (!expectedTokens.length) return 0;
  const hits = expectedTokens.filter((token) => actual.includes(token) || (token.length >= 4 && compactActual.includes(token))).length;
  return Math.round((hits / expectedTokens.length) * 20);
}

/** Higher scores are better; hard penalties demote karaoke/instrumental mismatches. */
export function scoreTrackMatch(
  candidate: MatchCandidate,
  target: { title?: string; artist?: string; query?: string },
): number {
  const title = normalize(candidate.title);
  const artist = normalize(candidate.artist);
  const expectedTitle = normalize(target.title);
  const expectedArtist = normalize(target.artist);
  let score = 0;

  if (expectedTitle && title) {
    if (title === expectedTitle) score += 60;
    else if (title.includes(expectedTitle) || expectedTitle.includes(title)) score += 40;
    else {
      const parts = tokens(expectedTitle);
      if (parts.length) score += Math.round((parts.filter((part) => title.includes(part)).length / parts.length) * 30);
    }
  }
  if (expectedArtist) score += artistScore(artist, expectedArtist);

  if (!expectedTitle && !expectedArtist && target.query) {
    const query = normalize(target.query);
    const queryTokens = tokens(query);
    const combined = `${title} ${artist}`.trim();
    if (queryTokens.length && combined) {
      score += Math.round((queryTokens.filter((part) => combined.includes(part)).length / queryTokens.length) * 70);
      if (combined === query) score += 20;
    }
  }

  const tags = normalize(`${candidate.title ?? ""} ${candidate.album ?? ""}`);
  const request = normalize(`${target.query ?? ""} ${target.title ?? ""}`);
  if (/\b(off vocal|instrumental|karaoke|tribute|tv size|radio edit)\b/.test(tags) && !/\b(off vocal|instrumental|karaoke|tribute|tv size|radio edit)\b/.test(request)) score -= 45;
  if (/\b(live|acoustic|demo|remix|cover)\b/.test(tags) && !/\b(live|acoustic|demo|remix|cover)\b/.test(request)) score -= 22;
  return score;
}
