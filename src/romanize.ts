import { normalizeTrackText } from "./normalize.js";

/**
 * Checks whether a romanized name can be the reading of a Japanese one, e.g.
 * "Gomennasai ga ienakute" and "ごめんなさいが言えなくて".
 *
 * Kana have fixed readings. Kanji do not, so each one only has to be covered by
 * a few letters. This verifies two known names against each other. It never
 * invents a reading, and names with too little kana are left unverified.
 */

const KANA: Record<string, string> = {
  あ: "a", い: "i", う: "u", え: "e", お: "o",
  か: "ka", き: "ki", く: "ku", け: "ke", こ: "ko", が: "ga", ぎ: "gi", ぐ: "gu", げ: "ge", ご: "go",
  さ: "sa", し: "sh?i", す: "su", せ: "se", そ: "so", ざ: "za", じ: "[jz]i", ず: "zu", ぜ: "ze", ぞ: "zo",
  た: "ta", ち: "(?:ch|t)i", つ: "ts?u", て: "te", と: "to", だ: "da", ぢ: "(?:j|z|d)i", づ: "[zd]z?u", で: "de", ど: "do",
  な: "na", に: "ni", ぬ: "nu", ね: "ne", の: "no",
  は: "(?:ha|wa)", ひ: "hi", ふ: "[fh]u", へ: "h?e", ほ: "ho",
  ば: "ba", び: "bi", ぶ: "bu", べ: "be", ぼ: "bo", ぱ: "pa", ぴ: "pi", ぷ: "pu", ぺ: "pe", ぽ: "po",
  ま: "ma", み: "mi", む: "mu", め: "me", も: "mo", や: "ya", ゆ: "yu", よ: "yo",
  ら: "ra", り: "ri", る: "ru", れ: "re", ろ: "ro", わ: "wa", を: "w?o", ん: "[nm]", ゔ: "vu",
  ぁ: "a", ぃ: "i", ぅ: "u", ぇ: "e", ぉ: "o", っ: "[a-z]?", ー: "[aeiou]?",
};
// Consonant of a kana that is followed by a small ya, yu or yo.
const YOON: Record<string, string> = {
  き: "ky", ぎ: "gy", し: "s[hy]", じ: "(?:jy?|zy)", ち: "(?:ch|ty)", に: "ny", ひ: "hy", び: "by", ぴ: "py", み: "my", り: "ry",
};
const SMALL_Y: Record<string, string> = { ゃ: "a", ゅ: "u", ょ: "o" };
// Loanword combinations: consonant used before a small vowel.
const FOREIGN: Record<string, string> = {
  ふ: "f", ゔ: "v", て: "t", で: "d", と: "t", ど: "d", う: "w", し: "sh", じ: "j", ち: "ch", つ: "ts",
};
const SMALL_VOWEL: Record<string, string> = { ぁ: "a", ぃ: "i", ぅ: "u", ぇ: "e", ぉ: "o" };
const KANJI = /\p{Script=Han}/u;
const LETTERS_PER_KANJI = 6;
const MIN_KANA = 2;

/** Singing-synth voices appear on thousands of unrelated songs and covers. */
const VOICES = new Set([
  "重音テト", "kasaneteto", "初音ミク", "hatsunemiku", "鏡音リン", "kagaminerin", "鏡音レン", "kagaminelen",
  "鏡音リンレン", "巡音ルカ", "megurineluka", "kaito", "meiko", "gumi", "megpoidgumi", "ia", "可不", "kafu", "flower", "vflower",
  "歌愛ユキ", "kaaiyuki", "音街ウナ", "otomachiuna", "結月ゆかり", "yuzukiyukari", "ずんだもん", "zundamon", "足立レイ", "adachirei",
]);

export function isSynthVoice(name: string): boolean {
  return VOICES.has(normalizeTrackText(name).replace(/(?:sv|ai|v\d)$/u, ""));
}

function toHiragana(value: string): string {
  return value.replace(/[ァ-ヴ]/gu, char => String.fromCodePoint(char.codePointAt(0)! - 0x60));
}

function readingPattern(name: string): RegExp | null {
  const chars = [...toHiragana(normalizeTrackText(name))];
  if (chars.length > 40) return null;
  let source = "";
  let kana = 0;
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    const next = chars[i + 1] ?? "";
    if (YOON[char] && SMALL_Y[next]) { source += YOON[char] + SMALL_Y[next]; kana += 2; i++; }
    else if (FOREIGN[char] && SMALL_VOWEL[next]) { source += FOREIGN[char] + SMALL_VOWEL[next]; kana += 2; i++; }
    // A lengthened o or u is often written with a single letter.
    else if (char === "う" && /[ouおうょゅこそとのほもよろごぞどぼぽくすつぬふむゆるぐずぶぷ]/u.test(chars[i - 1] ?? "")) source += "u?";
    else if (KANA[char]) { source += KANA[char]; if (char !== "ー" && char !== "っ") kana++; }
    else if (KANJI.test(char)) {
      // One group per run of kanji keeps matching fast for long names.
      let count = 1;
      while (KANJI.test(chars[i + 1] ?? "")) { count++; i++; }
      source += `[a-z]{${count},${count * LETTERS_PER_KANJI}}`;
    }
    else if (/[a-z0-9]/u.test(char)) source += char;
    else return null;
  }
  return kana >= MIN_KANA && source.replace(/\[[^\]]*\](?:\{[^}]*\}|\?)?/gu, "").length >= 3
    ? new RegExp(`^${source}$`, "u") : null;
}

/** Whether a Latin-script name is a possible reading of a Japanese name. */
export function isRomanizationOf(latin: string, japanese: string): boolean {
  const key = normalizeTrackText(latin);
  return /^[a-z0-9]+$/u.test(key) && !!readingPattern(japanese)?.test(key);
}

/** The part of a query that spells a Japanese name in Latin letters, exactly as written there. */
export function findRomanizedName(query: string, japanese: string): string | undefined {
  const pattern = readingPattern(japanese);
  if (!pattern) return undefined;
  let best: string | undefined;
  for (const part of query.normalize("NFKC").split(/[,;()[\]【】]|\s[-–—|]\s/u)) {
    const words = [...part.matchAll(/[\p{L}\p{N}\p{M}'’]+/gu)];
    for (let start = 0; start < words.length; start++) {
      for (let end = start; end < Math.min(words.length, start + 8); end++) {
        const text = part.slice(words[start]!.index, words[end]!.index + words[end]![0].length);
        // The shortest reading keeps words of a translated title out of the name.
        if (pattern.test(normalizeTrackText(text)) && (!best || text.length < best.length)) best = text;
      }
    }
  }
  return best;
}

export function splitArtists(value?: string): string[] {
  return (value ?? "").split(/\s*[,;、/&+]\s*/u).map(name => name.trim()).filter(Boolean);
}

/**
 * Echo compares artists as text, so it refuses "読谷あかね" for a library entry
 * saved as "Yomitan Akane". Where the query spells an artist of this track in
 * Latin letters, return that spelling. A cover keeps its own artist.
 */
export function artistAsRequested(query: string, artist?: string): string | undefined {
  const names = splitArtists(artist);
  const requested = names.map(name => findRomanizedName(query, name));
  if (!names.some((name, index) => requested[index] && !isSynthVoice(name))) return artist;
  return names.map((name, index) => requested[index] ?? name).join(", ");
}
