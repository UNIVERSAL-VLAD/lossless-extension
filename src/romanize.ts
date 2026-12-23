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
const LETTERS_PER_KANJI = 8;
const MIN_KANA = 2;

/** Singing-synth voices appear on thousands of unrelated songs and covers. */
const VOICES = new Map<string, string[]>();
// Every spelling of a voice is listed with the same Latin name.
for (const [spelling, ...voices] of [
  ["重音テト", "teto"], ["kasaneteto", "teto"], ["初音ミク", "miku"], ["hatsunemiku", "miku"],
  ["鏡音リン", "rin"], ["kagaminerin", "rin"], ["鏡音レン", "len"], ["kagaminelen", "len"], ["鏡音リンレン", "rin", "len"],
  ["巡音ルカ", "luka"], ["megurineluka", "luka"], ["kaito", "kaito"], ["meiko", "meiko"], ["gumi", "gumi"], ["megpoidgumi", "gumi"],
  ["ia", "ia"], ["可不", "kafu"], ["kafu", "kafu"], ["flower", "flower"], ["vflower", "flower"], ["歌愛ユキ", "yuki"], ["kaaiyuki", "yuki"],
  ["音街ウナ", "una"], ["otomachiuna", "una"], ["結月ゆかり", "yukari"], ["yuzukiyukari", "yukari"],
  ["ずんだもん", "zundamon"], ["zundamon", "zundamon"], ["足立レイ", "rei"], ["adachirei", "rei"],
] as Array<[string, ...string[]]>) VOICES.set(spelling, voices);

function voicesOf(name: string): string[] {
  return VOICES.get(normalizeTrackText(name).replace(/(?:sv|ai|v\d)$/u, "")) ?? [];
}

export function isSynthVoice(name: string): boolean {
  return voicesOf(name).length > 0;
}

/** Synth voices named as artists or in a credit such as "(feat. 初音ミク)", in one spelling. */
export function creditedVoices(title: string, artist?: string): string[] {
  const credits = [...title.normalize("NFKC").matchAll(/[(\[【]\s*(?:feat|ft|featuring|with|w\/|cu)(?:\.|\s)\s*([^)\]】]*)/giu)];
  return [...new Set([...splitArtists(artist), ...credits.flatMap(credit => splitArtists(credit[1]))].flatMap(voicesOf))];
}

/** Producers release one song with several voices. Those are different recordings. */
export function voicesConflict(a: string[], b: string[]): boolean {
  return a.length > 0 && b.length > 0 && !a.some(voice => b.includes(voice));
}

/**
 * One spelling step: a source that covers `min` to `max` letters. Steps are
 * matched by tracking every reachable position instead of as one large regular
 * expression, whose backtracking can take seconds for some names.
 */
type Step = { source: RegExp | null; min: number; max: number };
type Pattern = { steps: Step[]; skipVowels: boolean };
const MAX_LETTERS = 100;
const SKIPPED = /[aeiouywh]/u;

const compiled = new Map<string, Step>();
/** Sources come only from the fixed tables above and below, so the cache stays small. */
function step(source: string): Step {
  let known = compiled.get(source);
  if (!known) compiled.set(source, known = { source: new RegExp(`^(?:${source})$`, "u"), min: 0, max: 3 });
  return known;
}
const anyLetters = (min: number, max: number): Step => ({ source: null, min, max });

function matches({ steps, skipVowels }: Pattern, key: string): boolean {
  if (key.length > MAX_LETTERS) return false;
  let positions = new Set([0]);
  const skip = () => {
    if (!skipVowels) return;
    for (const position of positions) if (SKIPPED.test(key[position] ?? "")) positions.add(position + 1);
  };
  for (const { source, min, max } of steps) {
    if (source) skip();
    const next = new Set<number>();
    for (const position of positions) {
      for (let end = position + min; end <= Math.min(key.length, position + max); end++)
        if (!source || source.test(key.slice(position, end))) next.add(end);
    }
    if (!next.size) return false;
    positions = next;
  }
  skip();
  return positions.has(key.length);
}

function toHiragana(value: string): string {
  return value.replace(/[ァ-ヴ]/gu, char => String.fromCodePoint(char.codePointAt(0)! - 0x60));
}

function readingPattern(name: string): Pattern | null {
  const chars = [...toHiragana(normalizeTrackText(name))];
  if (chars.length > 40) return null;
  const steps: Step[] = [];
  let kana = 0;
  let letters = 0;
  for (let i = 0; i < chars.length; i++) {
    const char = chars[i]!;
    const next = chars[i + 1] ?? "";
    if (YOON[char] && SMALL_Y[next]) { steps.push(step(YOON[char] + SMALL_Y[next])); kana += 2; letters += 2; i++; }
    else if (FOREIGN[char] && SMALL_VOWEL[next]) { steps.push(step(FOREIGN[char] + SMALL_VOWEL[next])); kana += 2; letters += 2; i++; }
    // A lengthened o or u is often written with a single letter.
    else if (char === "う" && /[ouおうょゅこそとのほもよろごぞどぼぽくすつぬふむゆるぐずぶぷ]/u.test(chars[i - 1] ?? "")) steps.push(step("u?"));
    else if (KANA[char]) {
      steps.push(step(KANA[char]));
      if (char !== "ー" && char !== "っ") { kana++; letters += /^[aiueo]$|^\[nm\]$/u.test(KANA[char]) ? 1 : 2; }
    }
    else if (KANJI.test(char)) steps.push(anyLetters(1, LETTERS_PER_KANJI));
    else if (/[a-z0-9]/u.test(char)) { steps.push(step(char)); letters++; }
    else return null;
  }
  return kana >= MIN_KANA && letters >= 3 ? { steps, skipVowels: false } : null;
}

// Consonants of katakana loanwords, as English may spell them. Vowels are too
// irregular ("マグネタイト" is "Magnetite") and are skipped.
const LOAN_CONSONANTS: Array<[string, string]> = [
  ["かきくけこ", "[kcq]{1,2}"], ["がぎぐげご", "g{1,2}"], ["さすせそ", "(?:[scz]{1,2}|th)"], ["し", "(?:sh|[sc]{1,2})"], ["ざずぜぞ", "[zs]{1,2}"],
  ["じぢ", "(?:[jzg]{1,2}|d)"], ["たてと", "t{1,2}"], ["ち", "(?:t?ch|t)"], ["つ", "(?:t[sz]?|z)"], ["だでどづ", "d{1,2}"], ["なにぬねの", "n{1,2}"],
  ["ばびぶべぼゔ", "[bv]{1,2}"], ["ぱぴぷぺぽ", "p{1,2}"], ["ふ", "(?:f{1,2}|ph|h)"], ["まみむめも", "m{1,2}"], ["らりるれろ", "[rl]{1,2}"], ["ん", "[nm]"],
];
const MIN_LOAN_CONSONANTS = 4;

/** Pattern for a katakana loanword, optionally after a kanji surname. */
function loanwordPattern(name: string): Pattern | null {
  const parts = /^(\p{Script=Han}{0,4})([ァ-ヴー]{4,20})$/u.exec(normalizeTrackText(name));
  if (!parts) return null;
  const consonants: string[] = [];
  for (const char of toHiragana(parts[2]!)) {
    const consonant = LOAN_CONSONANTS.find(([kana]) => kana.includes(char));
    if (consonant) consonants.push(consonant[1]);
    // English spells some long vowels with an r ("スター" is "star").
    else if (char === "ー") consonants.push("r?");
  }
  if (consonants.filter(item => item !== "r?").length < MIN_LOAN_CONSONANTS) return null;
  const surname = [...parts[1]!].map(() => anyLetters(1, LETTERS_PER_KANJI));
  return { steps: [...surname, ...consonants.map(step)], skipVowels: true };
}

function namePatterns(name: string): Pattern[] {
  return [readingPattern(name), loanwordPattern(name)].filter(pattern => pattern !== null);
}

/** Whether a name has enough kana for a different spelling to rule it out. */
export function hasKnownReading(name: string): boolean {
  return namePatterns(name).length > 0;
}

/** Whether a Latin-script name is a possible reading of a Japanese name. */
export function isRomanizationOf(latin: string, japanese: string): boolean {
  const key = normalizeTrackText(latin);
  return /^[a-z0-9]+$/u.test(key) && namePatterns(japanese).some(pattern => matches(pattern, key));
}

type Span = { text: string; key: string };

/** Every run of up to eight words of a query, shortest first. */
export function nameSpans(query: string): Span[] {
  const spans: Span[] = [];
  for (const part of query.normalize("NFKC").split(/[,;()[\]【】]|\s[-–—|]\s/u)) {
    const words = [...part.matchAll(/[\p{L}\p{N}\p{M}'’]+/gu)].slice(0, 40);
    const keys = words.map(word => normalizeTrackText(word[0]));
    for (let start = 0; start < words.length; start++) {
      let key = "";
      for (let end = start; end < Math.min(words.length, start + 8); end++) {
        key += keys[end];
        if (!/^[a-z0-9]+$/u.test(key)) break;
        spans.push({ key, text: part.slice(words[start]!.index, words[end]!.index + words[end]![0].length) });
      }
    }
  }
  return spans.sort((a, b) => a.text.length - b.text.length);
}

/**
 * The part of a query that spells a Japanese name in Latin letters, exactly as
 * written there. The shortest one keeps words of a translated title out.
 */
export function findRomanizedName(spans: Span[], japanese: string): string | undefined {
  const patterns = namePatterns(japanese);
  return patterns.length ? spans.find(({ key }) => patterns.some(pattern => matches(pattern, key)))?.text : undefined;
}

export function splitArtists(value?: string): string[] {
  return (value ?? "").split(/\s*[,;、/&+]\s*/u).map(name => name.trim()).filter(Boolean);
}
