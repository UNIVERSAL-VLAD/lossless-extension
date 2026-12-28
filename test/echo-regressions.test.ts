import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { findRomanizedName, isRomanizationOf, nameSpans } from "../src/romanize.js";
import { filterRelevantSearchResults, hasStrongSearchMatch, normalizeTrack, searchQueryVariants } from "../src/normalize.js";

// Query strings below are the ones Echo really sends, taken from production logs.
const FLAC = new Uint8Array([0x66, 0x4c, 0x61, 0x43, 0, 0, 0, 0]);
type Handler = (url: URL, init?: RequestInit) => Response | Promise<Response>;

async function withFetch(handler: Handler, run: () => Promise<void>) {
  const original = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => handler(new URL(String(input)), init)) as typeof fetch;
  try { await run(); } finally { globalThis.fetch = original; }
}
function catalogs(rows: { muzo?: any[]; kugou?: any[]; kuwo?: any[] }, onSearch?: (query: string) => void): Handler {
  return url => {
    if (url.hostname === "data.kouzu.in" && url.pathname.endsWith("/search")) {
      onSearch?.(url.searchParams.get("q")!);
      return Response.json({ sections: [{ items: rows.muzo ?? [] }] });
    }
    if (url.hostname === "mobiles.kugou.com") return Response.json({ status: 1, data: { info: rows.kugou ?? [] } });
    if (url.hostname === "search.kuwo.cn") return Response.json({ abslist: rows.kuwo ?? [] });
    if (url.hostname === "music.163.com") return Response.json({ result: { songs: [] } });
    if (url.hostname === "music-api.gdstudio.xyz") return Response.json([]);
    throw new Error("unexpected " + url);
  };
}
const muzoRow = (id: string, title: string, artist: string, durationSeconds = 200) =>
  ({ type: "song", videoId: id, title, artists: [{ name: artist }], durationSeconds });
const kugouRow = (songname: string, singername: string, duration = 200) =>
  ({ hash: "a".repeat(32), sqhash: "b".repeat(32), songname, singername, duration, sqfilesize: 1 });
const kuwoRow = (SONGNAME: string, ARTIST: string, duration = 200) =>
  ({ MUSICRID: "MUSIC_1", SONGNAME, ARTIST, DURATION: String(duration), FORMATS: "FLAC" });
const payloadOf = (id: string) => JSON.parse(Buffer.from(
  Buffer.from(id.split("_")[1]!, "base64url").toString().slice("primary1_".length), "base64url").toString());
const rootId = (payload: object) => normalizeTrack({
  upstreamId: "primary1_" + Buffer.from(JSON.stringify(payload)).toString("base64url"), title: "x",
}).id;
const titles = (query: string, tracks: Array<{ title: string; artist?: string }>) =>
  filterRelevantSearchResults(query, tracks).map(track => track.title);

test("artist-first and unaccented queries find the requested song", () => {
  assert.deepEqual(titles("Daft Punk Get Lucky", [
    { title: "Daft Punk Tribute", artist: "Karaoke" }, { title: "Get Lucky", artist: "Daft Punk" },
  ]), ["Get Lucky"]);
  assert.deepEqual(titles("Beyonce Halo", [{ title: "Halo", artist: "Beyoncé" }]), ["Halo"]);
  assert.deepEqual(titles("Stefan Banica Super Love", [{ title: "Super Love", artist: "Ștefan Bănică" }]), ["Super Love"]);
  assert.deepEqual(titles("Rockin' Around The Christmas Tree Brenda Lee", [
    { title: "Rockin’ Around the Christmas Tree", artist: "Brenda Lee" },
  ]), ["Rockin’ Around the Christmas Tree"]);
});

test("original recording ranks above remixes and karaoke unless one is requested", () => {
  const tracks = [
    { title: "Aria Math (Protostar Remix)", artist: "C418" }, { title: "Aria Math", artist: "C418" },
  ];
  assert.equal(titles("Aria Math C418", tracks)[0], "Aria Math");
  assert.equal(titles("Aria Math (Protostar Remix) C418", tracks)[0], "Aria Math (Protostar Remix)");
  assert.equal(titles("寂句 - JACK-UP Yomitan Akane", [
    { title: "寂句 (カラオケ)", artist: "歌っちゃ王" }, { title: "寂句", artist: "読谷あかね" },
  ])[0], "寂句");
});

test("Echo's romanized-artist and reversed queries match the native title", () => {
  const tracks = [
    { title: "JACK UP", artist: "Another Band" }, { title: "寂句 (feat. 重音テト)", artist: "読谷あかね" },
  ];
  for (const query of ["寂句 - JACK-UP Yomitan Akane", "JACK-UP 寂句", "寂句 読谷あかね"]) {
    assert.deepEqual(titles(query, tracks), [tracks[1]!.title], query);
    assert.ok(searchQueryVariants(query).slice(0, 3).includes("寂句"), query);
  }
  assert.equal(searchQueryVariants("冷たいな (cu 重音テト) ごめんなさいが言えなくて")[1], "冷たいな");
});

test("long vowel marks and digits stay part of a Japanese title", () => {
  assert.equal(searchQueryVariants("チェリーポップ - Cherry Pop DECO*27")[1], "チェリーポップ");
  assert.equal(searchQueryVariants("1000年生きてる - Living Millennium iyowa")[1], "1000年生きてる");
  assert.deepEqual(titles("オーバーライド - Override Yoshida Yasei", [
    { title: "オレンジ", artist: "7!!" }, { title: "オーバーライド", artist: "吉田夜世" },
  ]), ["オーバーライド"]);
  assert.deepEqual(titles("좋은 날 아이유", [{ title: "Good Day", artist: "X" }, { title: "좋은 날", artist: "아이유" }]), ["좋은 날"]);
});

test("a title that merely contains the query does not stop the search", () => {
  assert.equal(hasStrongSearchMatch("冷たいな - You're cold", [{ title: "手、冷たいな", artist: "KIMOCEAN" }]), false);
  assert.equal(hasStrongSearchMatch("冷たいな - You're cold", [{ title: "冷たいな", artist: "重音テト" }]), true);
});

test("root search returns the requested title, not the whole query, with a relevant Kugou hit above Muzo noise", async () => {
  const env = { MUZO_API_KEY: "titles" };
  await withFetch(catalogs({
    muzo: [muzoRow("aaaaaaaaaaa", "Cold Night, War", "Noise"), muzoRow("bbbbbbbbbbb", "You're Cold", "Heize")],
    kugou: [kugouRow("冷たいな", "ごめんなさいが言えなくて、重音テト")],
  }), async () => {
    const response = await worker.fetch(new Request("https://x.example/search?q=" +
      encodeURIComponent("冷たいな - You're cold Gomennasai ga ienakute")), env);
    const { tracks } = await response.json() as { tracks: any[] };
    assert.deepEqual(tracks.map(track => [track.title, track.provider]), [["冷たいな - You're cold", "Kugou"]]);
  });
});

test("Echo and browser parameters produce the same ordered result IDs", async () => {
  const env = { MUZO_API_KEY: "same-order" };
  await withFetch(catalogs({
    muzo: [muzoRow("aaaaaaaaaaa", "タタキナ", "ミ瑞")], kugou: [kugouRow("タタキナ", "ミ瑞、重音テトSV")],
  }), async () => {
    const ids = async (suffix: string) => ((await (await worker.fetch(new Request(
      "https://x.example/search?q=" + encodeURIComponent("タタキナ") + suffix), env)).json()) as any).tracks.map((t: any) => t.id);
    const echo = await ids("");
    assert.equal(echo.length, 2);
    assert.deepEqual(await ids("&quality=LOSSLESS&atmos=auto"), echo);
    const first = payloadOf(echo[0]);
    assert.equal(first.source, "muzo");
    assert.deepEqual(first.fallbacks.map((item: any) => item.source), ["kugou"]);
  });
});

test("fallbacks link credited titles but never remixes, other artists or other lengths", async () => {
  const env = { MUZO_API_KEY: "links" };
  const linked = async (title: string, artist: string, duration: number) => {
    let result: any[] = [];
    await withFetch(catalogs({ muzo: [muzoRow("aaaaaaaaaaa", "遭難", "Yowane", 142)], kugou: [kugouRow(title, artist, duration)] }), async () => {
      const response = await worker.fetch(new Request("https://x.example/search?q=" + encodeURIComponent("遭難 " + title + artist + duration)), env);
      const { tracks } = await response.json() as { tracks: any[] };
      result = payloadOf(tracks.find(track => track.provider === "Muzo").id).fallbacks;
    });
    return result.length;
  };
  assert.equal(await linked("遭難 (feat. 重音テト)", "Yowane、重音テト", 143), 1);
  assert.equal(await linked("遭難 (Distress)", "Yowane", 142), 1);
  assert.equal(await linked("遭難 (Remix)", "Yowane", 142), 0);
  assert.equal(await linked("遭難", "東京事変", 142), 0);
  assert.equal(await linked("遭難", "Yowane", 200), 0);
});

test("an outage is reported and an empty result is not cached", async () => {
  const env = { MUZO_API_KEY: "outage" };
  const search = () => worker.fetch(new Request("https://x.example/search?q=Halo"), env);
  await withFetch(() => { throw new Error("down"); }, async () => { assert.equal((await search()).status, 500); });
  await withFetch(catalogs({}), async () => { assert.deepEqual(await (await search()).json(), { tracks: [] }); });
  await withFetch(catalogs({ muzo: [muzoRow("aaaaaaaaaaa", "Halo", "Beyoncé")] }), async () => {
    assert.equal(((await (await search()).json()) as any).tracks.length, 1);
  });
});

test("track IDs with long Japanese metadata and four fallbacks remain playable", async () => {
  const item = (source: string, id: string) => ({ source, id, title: "バゥムクゥヘン・エンドロゥル".repeat(3), artist: "ごめんなさいが言えなくて", duration: 210 });
  const id = rootId({ ...item("muzo", "muzo:abcdefghijk"), fallbacks: ["1", "2", "3", "4"].map(n => item("netease", n)) });
  assert.ok(id.length > 2048);
  await withFetch(() => new Response(null, { status: 404 }), async () => {
    const response = await worker.fetch(new Request("https://x.example/stream/" + id), { MUZO_API_KEY: "long" });
    assert.equal(((await response.json()) as any).error, "selected search result is not playable");
  });
});

for (const mode of ["ticket still valid after 10 minutes", "ticket expired", "CDN link expired"] as const) {
  test("Muzo playback continues when: " + mode, async () => {
    const env = { MUZO_API_KEY: "renew " + mode };
    const id = rootId({ source: "muzo", id: "muzo:abcdefghijk", title: "寂句", artist: "読谷あかね" });
    let resolved = 0;
    let dead = false;
    const realNow = Date.now;
    await withFetch((url, init) => {
      if (url.hostname === "data.kouzu.in") {
        resolved++;
        return Response.json({ format: "flac", url: `https://cdn.muzo.example/${resolved}.flac` });
      }
      if (dead && url.pathname === "/1.flac") return new Response("expired", { status: 403 });
      return new Response(FLAC, { status: 206, headers: {
        "Content-Type": "audio/flac", "Content-Range": "bytes 0-7/1000", "X-Range": new Headers(init?.headers).get("Range") ?? "",
      } });
    }, async () => {
      const stream = await (await worker.fetch(new Request("https://x.example/stream/" + id), env)).json() as { url: string };
      if (mode === "ticket still valid after 10 minutes") Date.now = () => realNow() + 10 * 60_000;
      if (mode === "ticket expired") Date.now = () => realNow() + 24 * 60 * 60_000;
      if (mode === "CDN link expired") dead = true;
      try {
        const audio = await worker.fetch(new Request(stream.url, { headers: { Range: "bytes=0-7" } }), env);
        assert.equal(audio.status, 206);
        assert.equal(audio.headers.get("Content-Range"), "bytes 0-7/1000");
        assert.equal(resolved, mode === "ticket still valid after 10 minutes" ? 1 : 2);
      } finally { Date.now = realNow; }
    });
  });
}

test("an expired NetEase link is renewed for the same track, never another provider", async () => {
  const id = rootId({ source: "netease", id: "5", title: "Halo", artist: "Beyoncé",
    fallbacks: [{ source: "joox", id: "joox:1", title: "Halo", artist: "Beyoncé" }] });
  let link = 0;
  let expired = false;
  await withFetch(url => {
    if (url.hostname === "api.qijieya.cn")
      return new Response(null, { status: 302, headers: { Location: `https://m1.music.126.net/${++link}.flac` } });
    assert.equal(url.hostname, "m1.music.126.net");
    if (link === 2 && url.pathname === "/1.flac") throw new Error("old link must not be reused");
    if (expired && url.pathname === "/1.flac") return new Response("gone", { status: 403 });
    return new Response(FLAC, { status: 206, headers: { "Content-Type": "audio/mpeg", "Content-Range": "bytes 0-7/1000" } });
  }, async () => {
    const stream = await (await worker.fetch(new Request("https://x.example/stream/" + id), {})).json() as { url: string };
    expired = true;
    const audio = await worker.fetch(new Request(stream.url, { headers: { Range: "bytes=0-7" } }), {});
    assert.equal(audio.status, 206);
    assert.equal(audio.headers.get("Content-Type"), "audio/flac");
    assert.equal(link, 2);
  });
});

test("Opus and MP3 bytes are never offered as FLAC", async () => {
  for (const magic of [[0x4f, 0x67, 0x67, 0x53], [0x49, 0x44, 0x33, 0x04], [0x1a, 0x45, 0xdf, 0xa3]]) {
    const id = rootId({ source: "muzo", id: "muzo:abcdefghijk", title: "タタキナ", artist: "ミ瑞",
      fallbacks: [{ source: "netease", id: "5", title: "タタキナ", artist: "ミ瑞" }] });
    await withFetch(url => {
      if (url.hostname === "data.kouzu.in") return Response.json({ format: "flac", url: "https://cdn.muzo.example/a.flac" });
      if (url.hostname === "api.qijieya.cn") return new Response(null, { status: 302, headers: { Location: "https://m1.music.126.net/a.flac" } });
      return new Response(new Uint8Array(magic), { status: 206, headers: { "Content-Type": "audio/flac" } });
    }, async () => {
      const response = await worker.fetch(new Request("https://x.example/stream/" + id), { MUZO_API_KEY: "magic" + magic });
      assert.equal(response.status, 404);
    });
  }
});

test("an MP3 chosen for a low quality request is labelled as MP3 through /audio", async () => {
  const id = rootId({ source: "netease", id: "5", title: "Halo", artist: "Beyoncé" });
  await withFetch(url => url.hostname === "api.qijieya.cn"
    ? new Response(null, { status: 302, headers: { Location: "https://m1.music.126.net/a.mp3" } })
    : new Response(new Uint8Array([0x49, 0x44, 0x33, 0x04]), { status: 206, headers: { "Content-Type": "audio/mpeg" } }),
  async () => {
    const stream = await (await worker.fetch(new Request("https://x.example/stream/" + id + "?quality=low"), {})).json() as { url: string; format: string };
    assert.equal(stream.format, "mp3");
    assert.equal((await worker.fetch(new Request(stream.url), {})).headers.get("Content-Type"), "audio/mpeg");
  });
});

test("covers that repeat the translated title do not outrank the original", () => {
  // Order and metadata as returned by the live catalogs on 2026-12-22.
  const tracks = [
    { title: "ビビデバ", artist: "星街すいせい" }, { title: "ビビデバ (feat. 初音ミク)", artist: "タカオカミズキ、初音ミク" },
    { title: "ビビデバ（BIBBIDIBA）", artist: "鈴木ゆいこ" }, { title: "ビビデバ (BIBBIDIBA)", artist: "化步" },
  ];
  for (const query of ["BIBBIDIBA ビビデバ", "ビビデバ - BIBBIDIBA Hoshimachi Suisei"])
    assert.equal(filterRelevantSearchResults(query, tracks)[0]?.artist, "星街すいせい", query);
  assert.equal(filterRelevantSearchResults("ビビデバ 化步", tracks)[0]?.artist, "化步");
});

test("Muzo is called once per search and left alone after a quota error", async () => {
  const env = { MUZO_API_KEY: "quota" };
  let calls = 0;
  let limited = false;
  const handler = catalogs({ kugou: [kugouRow("寂句", "読谷あかね")] });
  const search = (query: string) => worker.fetch(new Request("https://x.example/search?q=" + encodeURIComponent(query)), env);
  await withFetch((url, init) => {
    if (url.hostname === "data.kouzu.in") { calls++; if (limited) return new Response("", { status: 429 }); }
    return handler(url, init);
  }, async () => {
    await search("no such title anywhere");
    assert.equal(calls, 1);
    limited = true;
    for (const query of ["寂句 - JACK-UP Yomitan Akane", "JACK-UP 寂句", "寂句"])
      assert.equal(((await (await search(query)).json()) as any).tracks[0].provider, "Kugou");
    assert.equal(calls, 2, "only the call that received the 429 reaches Muzo");
  });
});

test("romanized names are verified against kana without guessing kanji", () => {
  for (const [latin, japanese] of [
    ["Gomennasai ga ienakute", "ごめんなさいが言えなくて"], ["Yomitan Akane", "読谷あかね"], ["Kasane Teto", "重音テト"],
    ["Hoshimachi Suisei", "星街すいせい"], ["Yunosuke", "ゆのすけ"], ["Hakame", "はかめ"], ["Nayutan Seijin", "ナユタン星人"],
    ["Tōkyō Shōjo", "とうきょう少女"], ["Zutto Mayonaka de Iinoni", "ずっと真夜中でいいのに"],
    ["Hiiragi Magnetite", "柊マグネタイト"],
  ] as const) assert.ok(isRomanizationOf(latin, japanese), latin);
  for (const [latin, japanese] of [
    ["HIMEHINA", "星街すいせい"], ["Mafumafu", "吉田夜世"], ["Miku", "ミ瑞"], ["Yunosuke", "読谷あかね"], ["Heize", "헤이즈"],
  ] as const) assert.ok(!isRomanizationOf(latin, japanese), latin);
  // Names like these once made a regular expression backtrack for seconds.
  const started = performance.now();
  for (const name of ["ラー".repeat(9), "漢あ".repeat(20), "っあ".repeat(20)])
    for (const letters of ["r", "a"]) isRomanizationOf(letters.repeat(99) + "x", name);
  assert.ok(performance.now() - started < 1000);
  assert.equal(findRomanizedName(nameSpans("寂句 - JACK-UP Yomitan Akane"), "読谷あかね"), "Yomitan Akane");
});

// A new key per search gives each one its own cache.
let searches = 0;
const searchRows = async (query: string, rows: Parameters<typeof catalogs>[0]) => {
  const env = { MUZO_API_KEY: "requested-names-" + searches++ };
  let result: any[] = [];
  await withFetch(catalogs(rows), async () => {
    const response = await worker.fetch(new Request("https://x.example/search?q=" + encodeURIComponent(query)), env);
    result = ((await response.json()) as { tracks: any[] }).tracks;
  });
  return result;
};
const named = (tracks: any[], provider: string) => tracks.filter(track => track.provider === provider).map(track => [track.title, track.artist]);

test("a confirmed Japanese result is returned under the names Echo sent", async () => {
  // Queries as Echo sent them on 2026-12-22 and 2026-12-23.
  for (const [query, title, artist, expected] of [
    ["テトリス - Tetoris Hiiragi Magnetite", "テトリス", "柊マグネタイト", ["テトリス - Tetoris", "Hiiragi Magnetite"]],
    ["テトリス - Tetoris Hiiragi Magnetite •", "テトリス", "柊マグネタイト、重音テト", ["テトリス - Tetoris", "Hiiragi Magnetite"]],
    ["寂句 - JACK-UP Yomitan Akane", "寂句", "読谷あかね", ["寂句 - JACK-UP", "Yomitan Akane"]],
    ["ネハン (cu 重音テト) Yunosuke, 重音テト", "ネハン", "ゆのすけ、重音テト", ["ネハン (cu 重音テト)", "Yunosuke, 重音テト"]],
    ["冷たいな - You're cold (feat. Kasane Teto) Gomennasai ga ienakute, Kasane Teto", "冷たいな", "ごめんなさいが言えなくて、重音テト",
      ["冷たいな - You're cold (feat. Kasane Teto)", "Gomennasai ga ienakute, Kasane Teto"]],
  ] as const) assert.deepEqual(named(await searchRows(query, { kugou: [kugouRow(title, artist)] }), "Kugou"), [expected], query);
});

test("covers, other versions and unconfirmed artists keep their catalog names", async () => {
  for (const [query, title, artist] of [
    ["テトリス - Tetoris Hiiragi Magnetite", "テトリス", "別の人、重音テト"],
    ["テトリス - Tetoris Hiiragi Magnetite", "テトリス (Remix)", "柊マグネタイト"],
    ["ビビデバ - BIBBIDIBA HIMEHINA", "ビビデバ", "星街すいせい"],
    ["テトリス - Tetoris Hiiragi Magnetite", "テト", "柊マグネタイト"],
    ["Tetoris テトリス", "テトリス", "柊マグネタイト"],
    ["テトリス", "テトリス", "柊マグネタイト"],
  ] as const) assert.deepEqual(named(await searchRows(query, { kugou: [kugouRow(title, artist)] }), "Kugou").filter(row => row[0] !== title || row[1] !== artist), [], query + artist);
});

test("a kanji-only artist needs Muzo's length and two agreeing catalogs", async () => {
  const query = "寂句 - Override Yoshida Yasei";
  const muzo = [muzoRow("aaaaaaaaaaa", "寂句 - Override", "Yoshida Yasei", 200)];
  const kuwo = (artist: string, duration = 200) => [kuwoRow("寂句", artist, duration)];
  const requested = [["寂句 - Override", "Yoshida Yasei"]];
  const original = [["寂句", "吉田夜世"]];
  const kugou = [kugouRow("寂句", "吉田夜世", 201)];
  const both = await searchRows(query, { muzo, kugou, kuwo: kuwo("吉田夜世") });
  assert.deepEqual(named(both, "Kugou"), requested);
  assert.deepEqual(payloadOf(both.find(track => track.provider === "Muzo").id).fallbacks.map((item: any) => item.source).sort(), ["kugou", "kuwo"]);
  assert.deepEqual(named(await searchRows(query, { muzo, kugou }), "Kugou"), original);
  assert.deepEqual(named(await searchRows(query, { muzo, kugou, kuwo: kuwo("翻唱者") }), "Kugou"), original);
  assert.deepEqual(named(await searchRows(query, { muzo, kugou, kuwo: kuwo("吉田夜世", 240) }), "Kugou"), original);
});

test("without Muzo, a translated title and a kanji-only artist still give Echo a match", async () => {
  // Out of quota on 2026-12-28, so Echo refused every row and played Opus.
  for (const [query, title, artist] of [
    ["ネハン - Nehan Yunosuke", "ネハン - Nehan", "Yunosuke"],
    ["ネハン - Nehan (feat. Kasane Teto) Yunosuke, Kasane Teto", "ネハン - Nehan", "Yunosuke"],
    // The border between title and artist is unknown, so both hold the word between them.
    ["ネハン - Nehan Yamada Yunosuke", "ネハン - Nehan Yamada", "Yamada Yunosuke"],
  ] as const) {
    // Both catalogs also list a song by ぺいぺい, whose reading is known to be another name.
    const kuwo = [kuwoRow("ネハン", "雄之助&重音テトSV", 213), { ...kuwoRow("ネハン", "別の人"), MUSICRID: "MUSIC_2" }, { ...kuwoRow("ネハン", "ぺいぺい", 33), MUSICRID: "MUSIC_3" }];
    const tracks = await searchRows(query, { kuwo, kugou: [kugouRow("ネハン", "雄之助、重音テトSV", 213),
      { ...kugouRow("ネハン", "ぺいぺい", 33), hash: "c".repeat(32), sqhash: "d".repeat(32) }] });
    assert.deepEqual([tracks[0].title, tracks[0].artist], [title, artist], query);
    assert.deepEqual(named(tracks, "Kuwo").filter(row => row[1] === "別の人").length, 1, "another artist keeps their name");
    const alone = await searchRows(query, { kuwo });
    assert.ok(alone.every(track => track.artist !== artist), "one catalog is not enough");
  }
});

test("a romanized Muzo result without FLAC plays the same recording from Kugou", async () => {
  const env = { MUZO_API_KEY: "romanized-fallback" };
  const handler = catalogs({
    muzo: [muzoRow("uJLk7GSsW4o", "冷たいな - You're cold (feat. Kasane Teto)", "Gomennasai ga ienakute", 207)],
    kugou: [kugouRow("冷たいな", "ごめんなさいが言えなくて、重音テト", 206)],
  });
  await withFetch((url, init) => {
    if (url.pathname.endsWith("/stream/lossless")) return new Response("", { status: 404 });
    if (url.hostname === "yy.kxwa.top") return Response.json({ url: "https://fs.kugou.com/a.flac" });
    if (url.hostname === "fs.kugou.com") {
      const flac = new Uint8Array(42);
      flac.set([0x66, 0x4c, 0x61, 0x43]);
      const info = (44100n << 44n) | (1n << 41n) | (15n << 36n) | (44100n * 206n);
      for (let i = 0; i < 8; i++) flac[18 + i] = Number((info >> BigInt(56 - i * 8)) & 255n);
      return new Response(flac, { status: 206, headers: { "Content-Range": "bytes 0-41/30000000" } });
    }
    return handler(url, init);
  }, async () => {
    const response = await worker.fetch(new Request("https://x.example/search?q=" +
      encodeURIComponent("冷たいな - You're cold Gomennasai ga ienakute")), env);
    const { tracks } = await response.json() as { tracks: any[] };
    assert.deepEqual(tracks.map(track => [track.provider, track.artist]), [
      ["Muzo", "Gomennasai ga ienakute"], ["Kugou", "Gomennasai ga ienakute"],
    ]);
    assert.deepEqual(payloadOf(tracks[0].id).fallbacks.map((item: any) => item.source), ["kugou"]);
    const stream = await worker.fetch(new Request("https://x.example/stream/" + tracks[0].id), env);
    assert.equal(stream.status, 200);
    const { url, format } = await stream.json() as { url: string; format: string };
    assert.equal(format, "flac");
    assert.equal(payloadOf(decodeURIComponent(new URL(url).pathname.split("/").pop()!)).source, "kugou");
  });
});

test("a cover is never linked through its title, length or synth voice", async () => {
  const env = { MUZO_API_KEY: "covers" };
  for (const [muzoArtist, kugouArtist] of [["HIMEHINA", "星街すいせい"], ["Someone, Kasane Teto", "読谷あかね、重音テト"], ["別の人, 重音テト", "読谷あかね、重音テト"]]) {
    const row = { ...muzoRow("aaaaaaaaaaa", "寂句", ""), artists: muzoArtist!.split(", ").map(name => ({ name })) };
    await withFetch(catalogs({ muzo: [row], kugou: [kugouRow("寂句", kugouArtist!)] }), async () => {
      const { tracks } = await (await worker.fetch(new Request("https://x.example/search?q=" + encodeURIComponent("寂句 " + muzoArtist)), env)).json() as { tracks: any[] };
      assert.deepEqual(payloadOf(tracks.find(track => track.provider === "Muzo").id).fallbacks, [], muzoArtist);
    });
  }
});

test("a Muzo result without FLAC or length is linked to the version with the requested voice", async () => {
  // As logged on 2026-12-23: Muzo answered 404 for this song and nothing else was tried.
  const query = "嘘HOLIC - LIEHOLIC (cu HATSUNE MIKU) yuugen";
  const row = { type: "song", videoId: "LkW_aRJJeyQ", title: "嘘HOLIC - LIEHOLIC (feat. HATSUNE MIKU)", artists: [{ name: "yuugen" }] };
  const kugou = [
    { ...kugouRow("嘘HOLIC (feat. 重音テト)", "yuugen、重音テト", 180), hash: "c".repeat(32) },
    { ...kugouRow("嘘HOLIC (feat. 初音ミク)", "yuugen、初音ミク", 180), hash: "d".repeat(32) },
    { ...kugouRow("嘘HOLIC (Instrumental)", "yuugen", 180), hash: "e".repeat(32) },
  ];
  for (const muzo of [[row], [{ ...row, title: "嘘HOLIC - LIEHOLIC" }], [{ ...row, durationSeconds: 181 }]]) {
    const tracks = await searchRows(query, { muzo, kugou });
    const top = payloadOf(tracks[0].id);
    assert.equal(top.source, "muzo");
    assert.equal(top.fallbacks.length, 1);
    assert.match(top.fallbacks[0].id, /^kugou:d{32}:/);
  }
  // Without Muzo, the requested voice comes first and carries the names Echo sent.
  const [first] = await searchRows(query, { kugou });
  assert.match(payloadOf(first.id).id, /^kugou:d{32}:/);
  assert.deepEqual([first.title, first.artist], ["嘘HOLIC - LIEHOLIC (cu HATSUNE MIKU)", "yuugen"]);
  // Nothing says which voice is meant, so neither version is chosen.
  const unclear = await searchRows("嘘HOLIC yuugen", { muzo: [{ ...row, title: "嘘HOLIC" }], kugou });
  assert.deepEqual(payloadOf(unclear.find(track => track.provider === "Muzo").id).fallbacks, []);
});

test("a second copy in the same catalog is kept as the last resort", async () => {
  const tracks = await searchRows("マシュマロ DECO*27", {
    kugou: [kugouRow("マシュマロ", "DECO*27、初音ミク"), { ...kugouRow("マシュマロ", "DECO*27、初音ミク"), hash: "c".repeat(32) }],
    kuwo: [kuwoRow("マシュマロ", "DECO*27")],
  });
  const kugou = payloadOf(tracks.find(track => track.provider === "Kugou").id);
  assert.deepEqual(kugou.fallbacks.map((item: any) => item.source), ["kuwo", "kugou"]);
});

test("one shared artist is enough when a catalog lists more of them", async () => {
  for (const [query, title, artist, expected] of [
    ["嘘HOLIC - LIEHOLIC (cu HATSUNE MIKU) yuugen", "嘘HOLIC (feat. 初音ミク)", "yuugen&初音ミク", ["嘘HOLIC - LIEHOLIC (cu HATSUNE MIKU)", "yuugen"]],
    ["嘘HOLIC - LIEHOLIC yuugen", "嘘HOLIC", "別の人&yuugen", ["嘘HOLIC - LIEHOLIC", "yuugen"]],
    ["Overclocked (cu Kasane Teto) DryftiN", "Overclocked", "DryftiN&重音テト", ["Overclocked (cu Kasane Teto)", "DryftiN"]],
    ["emotion engine (cu Kaiyko) Dazegxd", "emotion engine", "Kaiyko&Dazegxd", ["emotion engine (cu Kaiyko)", "Dazegxd"]],
    // No shared artist, or another version, keeps the catalog names.
    ["Overclocked (cu Kasane Teto) DryftiN", "Overclocked", "Someone&重音テト", ["Overclocked", "Someone, 重音テト"]],
    ["Overclocked DryftiN", "Overclocked (Remix)", "DryftiN&Someone", ["Overclocked (Remix)", "DryftiN, Someone"]],
  ] as const) assert.deepEqual(named(await searchRows(query, { kuwo: [kuwoRow(title, artist)] }), "Kuwo"), [expected], query + artist);
  const tracks = await searchRows("嘘HOLIC - LIEHOLIC (cu HATSUNE MIKU) yuugen", {
    muzo: [muzoRow("LkW_aRJJeyQ", "嘘HOLIC - LIEHOLIC (feat. HATSUNE MIKU)", "yuugen")], kuwo: [kuwoRow("嘘HOLIC (feat. 初音ミク)", "yuugen&初音ミク")],
  });
  assert.deepEqual(payloadOf(tracks[0].id).fallbacks.map((item: any) => item.source), ["kuwo"]);
});

test("a kanji-only artist confirmed by two catalogs is returned under the name Echo sent", async () => {
  const query = "オーバーライド Yoshida Yasei";
  const tracks = await searchRows(query, {
    kuwo: [kuwoRow("オーバーライド", "吉田夜世"), { ...kuwoRow("オーバーライド", "Elowen"), MUSICRID: "MUSIC_2" }, { ...kuwoRow("オーバーライド", "まふまふ"), MUSICRID: "MUSIC_3" }],
    kugou: [kugouRow("オーバーライド", "吉田夜世", 138), { ...kugouRow("オーバーライド", "all at once", 150), hash: "c".repeat(32), sqhash: "d".repeat(32) }],
  });
  assert.deepEqual(named(tracks, "Kuwo").filter(row => row[1] === "Yoshida Yasei"), [["オーバーライド", "Yoshida Yasei"]]);
  assert.deepEqual(named(tracks, "Kugou").filter(row => row[1] === "Yoshida Yasei"), [["オーバーライド", "Yoshida Yasei"]]);
  assert.equal(named(tracks, "Kuwo").filter(row => row[1] === "吉田夜世").length, 0);
});

test("a kanji-only artist listed by one catalog alone, or two competing artists, keeps its catalog name", async () => {
  const single = await searchRows("オーバーライド Yoshida Yasei", { kuwo: [kuwoRow("オーバーライド", "吉田夜世")] });
  assert.deepEqual(named(single, "Kuwo"), [["オーバーライド", "吉田夜世"]]);
  const competing = await searchRows("オーバーライド Yoshida Yasei", {
    kuwo: [kuwoRow("オーバーライド", "吉田夜世"), { ...kuwoRow("オーバーライド", "別の人"), MUSICRID: "MUSIC_2" }],
    kugou: [kugouRow("オーバーライド", "吉田夜世"), { ...kugouRow("オーバーライド", "別の人"), hash: "c".repeat(32), sqhash: "d".repeat(32) }],
  });
  assert.deepEqual(named(competing, "Kuwo").filter(row => row[1] !== "吉田夜世" && row[1] !== "別の人"), []);
  assert.ok(named(competing, "Kuwo").every(row => row[1] !== "Yoshida Yasei"));
});

test("Kugou is asked for the bare title when it returns nothing for the full query", async () => {
  const env = { MUZO_API_KEY: "bare-title" };
  const kugouKeywords: string[] = [];
  const handler: Handler = url => {
    if (url.hostname === "mobiles.kugou.com") {
      const keyword = url.searchParams.get("keyword")!;
      kugouKeywords.push(keyword);
      return Response.json({ status: 1, data: { info: keyword === "オーバーライド" ? [kugouRow("オーバーライド", "吉田夜世", 138)] : [] } });
    }
    if (url.hostname === "data.kouzu.in") return Response.json({ sections: [{ items: [] }] });
    if (url.hostname === "search.kuwo.cn") return Response.json({ abslist: [kuwoRow("オーバーライド", "吉田夜世", 138)] });
    if (url.hostname === "music.163.com") return Response.json({ result: { songs: [] } });
    if (url.hostname === "music-api.gdstudio.xyz") return Response.json([]);
    throw new Error("unexpected " + url);
  };
  await withFetch(handler, async () => {
    const response = await worker.fetch(new Request("https://x.example/search?q=" + encodeURIComponent("オーバーライド Yoshida Yasei")), env);
    const { tracks } = await response.json() as { tracks: any[] };
    assert.ok(kugouKeywords.includes("オーバーライド"), kugouKeywords.join(" | "));
    assert.deepEqual(named(tracks, "Kuwo"), [["オーバーライド", "Yoshida Yasei"]]);
  });
});

test("a failed Kuwo resolver is logged by name and reason, never by URL", async () => {
  const warnings: string[] = [];
  const original = console.warn;
  console.warn = (message: string) => { warnings.push(String(message)); };
  try {
    await withFetch(url => url.hostname === "search.kuwo.cn"
      ? Response.json({ abslist: [kuwoRow("Halo", "Beyoncé", 200)] })
      : new Response("down", { status: 500 }), async () => {
      const { tracks } = await (await worker.fetch(new Request("https://x.example/search?q=Halo"), { MUZO_API_KEY: "kuwo-log" })).json() as { tracks: any[] };
      const response = await worker.fetch(new Request("https://x.example/stream/" + tracks[0].id), { MUZO_API_KEY: "kuwo-log" });
      assert.equal(response.status, 404);
    });
  } finally { console.warn = original; }
  const failed = warnings.filter(line => line.includes("KUWO_RESOLVER_FAILED"));
  assert.equal(failed.length, 3, "one line per resolver");
  for (const line of failed) {
    assert.doesNotMatch(line, /https?:\/\//);
    assert.match(line, /"resolver":"(kxwa|haitangw|nxinxz)"/);
  }
});
