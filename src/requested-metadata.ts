import { coreTitle, isAlternateVersion, normalizeTrackText, searchTrackIdentity } from "./normalize.js";
import { creditedVoices, findRomanizedName, hasKnownReading, isSynthVoice, nameSpans, splitArtists, voicesConflict } from "./romanize.js";
import type { QobuzTrack } from "./types.js";

/**
 * Echo sends "<title> <artist>" and drops a result whose names are written
 * differently from its library entry ("柊マグネタイト" for "Hiiragi Magnetite", or
 * an extra artist). Once a result has the requested title and at least one
 * requested artist, return it under the names Echo sent. Everything else keeps
 * its catalog names, because a cover returned under the original artist's name
 * would play the wrong song.
 */
export function withRequestedMetadata(query: string, tracks: QobuzTrack[]): QobuzTrack[] {
  const text = query.normalize("NFKC").replace(/\s+/gu, " ").trim();
  const wantsVersion = isAlternateVersion(text);
  const spans = nameSpans(text);
  const wantedText = normalizeTrackText(text);
  const exact = exactRequest(text, tracks);
  const agreed = exact ? agreedArtist(exact, tracks) : undefined;
  const wantedVoices = creditedVoices(text);
  const kanji = kanjiArtistAgreement(text, tracks);

  return tracks.map(track => {
    if (kanji && track.artist && normalizeTrackText(coreTitle(track.title)) === kanji.titleKey && artistKey(track) === kanji.artistKey &&
        !voicesConflict(wantedVoices, creditedVoices(track.title, track.artist)) && !(!wantsVersion && isAlternateVersion(track.title)))
      return { ...track, title: kanji.title, artist: kanji.artist };
    if (!track.artist || voicesConflict(wantedVoices, creditedVoices(track.title, track.artist)) || (!wantsVersion && isAlternateVersion(track.title))) return track;
    const title = normalizeTrackText(coreTitle(track.title));
    if (!title || !wantedText.startsWith(title)) return track;

    const spelled = splitArtists(track.artist).filter(name => !isSynthVoice(name))
      .map(name => NATIVE.test(name) ? findRomanizedName(spans, name) : findLatinName(text, spans, name)).find(Boolean);
    if (spelled) {
      const request = exact ?? splitAt(text, spelled);
      // The same artist may have another song whose title is only a part of this one.
      return request && title === normalizeTrackText(coreTitle(request.title)) ? { ...track, title: request.title, artist: request.artist } : track;
    }
    if (exact && agreed && artistKey(track) === agreed && title === normalizeTrackText(coreTitle(exact.title)) && closeInLength(track, exact.track))
      return { ...track, title: exact.title, artist: exact.artist };
    return track;
  });
}

const NATIVE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const LENGTH_TOLERANCE_SECONDS = 2;
type Request = { title: string; artist: string };

const sourceOf = (track: QobuzTrack) => searchTrackIdentity(track).split(":")[0]!;
const artistKey = (track: QobuzTrack) => normalizeTrackText(splitArtists(track.artist).find(name => !isSynthVoice(name)) ?? "");

function closeInLength(a: QobuzTrack, b: QobuzTrack): boolean {
  return a.duration !== undefined && b.duration !== undefined && Math.abs(a.duration - b.duration) <= LENGTH_TOLERANCE_SECONDS;
}

/**
 * Muzo uses the same YouTube Music names as Echo. A Muzo row whose title and
 * artist together are the query shows where Echo's title ends.
 */
function exactRequest(text: string, tracks: QobuzTrack[]): (Request & { track: QobuzTrack }) | undefined {
  const wanted = normalizeTrackText(text);
  for (const track of tracks) {
    if (sourceOf(track) !== "muzo" || !track.artist) continue;
    const withoutCredit = track.title.replace(/\s*[(\[](?:feat|ft|with|cu)[.\s][^)\]]*[)\]]/giu, "");
    for (const title of new Set([track.title, withoutCredit])) {
      for (const artist of new Set([track.artist, splitArtists(track.artist)[0] ?? ""])) {
        const key = normalizeTrackText(title);
        if (!artist || key + normalizeTrackText(artist) !== wanted) continue;
        for (const space of text.matchAll(/ /gu)) {
          if (normalizeTrackText(text.slice(0, space.index)) === key)
            return { track, title: text.slice(0, space.index).trim(), artist: tidyArtist(text.slice(space.index)) };
        }
      }
    }
  }
  return undefined;
}

type NativeRequest = Request & { native: string };

/** "<native title> <Latin artist>" */
function plainRequest(text: string): NativeRequest | undefined {
  const tail = LATIN_TAIL.exec(text);
  if (!tail) return undefined;
  const title = text.slice(0, tail.index).trim();
  const artist = tidyArtist(tail[1]!);
  return NATIVE.test(title) && !/[A-Za-z]|[-–—|]$/u.test(title) && artist ? { title, artist, native: title } : undefined;
}

/**
 * "<native title> - <Latin title> <Latin artist>". Only Muzo knows where the
 * Latin title ends. Without its rows, every word that can belong to either is
 * given to both, because Echo accepts extra words but not missing ones.
 */
function translatedRequest(text: string, tracks: QobuzTrack[]): NativeRequest | undefined {
  if (tracks.some(track => sourceOf(track) === "muzo")) return undefined;
  const plain = text.replace(/\s*[(\[](?:feat|ft|with|cu)[.\s][^)\]]*[)\]]/giu, "");
  const parts = /^([^A-Za-z]+?)\s+[-–—|]\s+([A-Za-z][A-Za-z0-9.'’ -]*)(?:,.*)?$/u.exec(plain);
  const words = parts?.[2]!.trim().split(/\s+/u) ?? [];
  if (!parts || !NATIVE.test(parts[1]!) || words.length < 2) return undefined;
  return { native: parts[1]!, title: `${parts[1]} - ${words.slice(0, -1).join(" ")}`, artist: words.slice(1).join(" ") };
}

const LATIN_TAIL = /\s+([A-Za-z][A-Za-z.'’ -]*[A-Za-z.])$/u;

/**
 * Echo sends "<native title> <Latin artist>", while a catalog may list the same
 * artist in kanji only, which no spelling can be matched to. Such a name is
 * accepted when two catalogs list it for that title and no other kanji artist
 * is listed by two catalogs too. A cover by one artist alone never qualifies.
 */
function kanjiArtistAgreement(text: string, tracks: QobuzTrack[]): (Request & { titleKey: string; artistKey: string }) | undefined {
  const request = translatedRequest(text, tracks) ?? plainRequest(text);
  if (!request) return undefined;
  const { title, artist, native } = request;
  const titleKey = normalizeTrackText(coreTitle(native));
  const spans = nameSpans(text);
  const sources = new Map<string, Set<string>>();
  for (const track of tracks) {
    if (normalizeTrackText(coreTitle(track.title)) !== titleKey) continue;
    const name = splitArtists(track.artist).find(item => !isSynthVoice(item));
    // Every kanji name counts as a rival, so only one artist may qualify. A name in
    // kana does not when its reading is nowhere in the query: "ぺいぺい" is not "Yunosuke".
    if (!name || !NATIVE.test(name) || hasKnownReading(name) && !findRomanizedName(spans, name)) continue;
    const key = normalizeTrackText(name);
    sources.set(key, (sources.get(key) ?? new Set()).add(sourceOf(track)));
  }
  const agreed = [...sources].filter(([, found]) => found.size >= 2);
  const [only] = agreed;
  return agreed.length === 1 && !hasKnownReading(only![0]) ? { title, artist, titleKey, artistKey: only![0] } : undefined;
}

/** An artist the catalog lists in Latin letters too, when the query's artist part starts with that name. */
function findLatinName(text: string, spans: ReturnType<typeof nameSpans>, name: string): string | undefined {
  const key = normalizeTrackText(name);
  const found = key ? spans.find(span => span.key === key)?.text : undefined;
  return found && /^\s*(?:$|[,&、•·])/u.test(text.slice(text.lastIndexOf(found) + found.length)) ? found : undefined;
}

/** Without a Muzo row, the title ends where the confirmed artist name begins. */
function splitAt(text: string, name: string): Request | undefined {
  const start = text.lastIndexOf(name);
  const title = text.slice(0, start).trim();
  // After a comma the name is a second artist, so the start is unknown.
  return start > 0 && !/[,&、(\[]$/u.test(title)
    ? { title: title.replace(/\s+[-–—|]$/u, ""), artist: tidyArtist(text.slice(start)) } : undefined;
}

function tidyArtist(value: string): string {
  return value.replace(/[\s•·|]+$/u, "").trim();
}

/**
 * Names without enough kana cannot be compared by sound. They count as the
 * requested artist only when two catalogs agree on the title, artist and Muzo's
 * length, and no other artist fits equally well.
 */
function agreedArtist(exact: Request & { track: QobuzTrack }, tracks: QobuzTrack[]): string | undefined {
  const title = normalizeTrackText(coreTitle(exact.title));
  const sources = new Map<string, Set<string>>();
  for (const track of tracks) {
    if (sourceOf(track) === "muzo" || normalizeTrackText(coreTitle(track.title)) !== title) continue;
    const names = splitArtists(track.artist);
    // The requested artist is listed under the requested spelling already.
    if (names.some(name => normalizeTrackText(name) === normalizeTrackText(splitArtists(exact.artist)[0] ?? ""))) return undefined;
    const name = names.find(item => !isSynthVoice(item));
    if (!name || !NATIVE.test(name) || !closeInLength(track, exact.track)) continue;
    const key = normalizeTrackText(name);
    sources.set(key, (sources.get(key) ?? new Set()).add(sourceOf(track)));
  }
  // Another artist of the same length makes the choice a guess.
  if (sources.size !== 1) return undefined;
  const [[key, found]] = [...sources] as [[string, Set<string>]];
  return found.size >= 2 && !hasKnownReading(key) ? key : undefined;
}
