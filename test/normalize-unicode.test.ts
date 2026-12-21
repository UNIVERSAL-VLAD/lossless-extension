import test from "node:test";
import assert from "node:assert/strict";
import { filterRelevantSearchResults } from "../src/normalize.js";

test("filters Japanese queries while ignoring Latin annotations", () => {
  const tracks = [
    { title: "遭難", artist: "東京事変" },
    { title: "Distress", artist: "Some English Artist" },
  ];
  assert.deepEqual(filterRelevantSearchResults("遭難 (Distress)", tracks), [tracks[0]]);
});

test("filters broad catalog noise for mixed Japanese and Latin queries", () => {
  const tracks = [
    { title: "Cold Night, War", artist: "Muzo Artist" },
    { title: "Cold 「冷えた」", artist: "You4Euphoria" },
    { title: "You're Cold", artist: "헤이즈 (Heize)" },
    { title: "冷たいな", artist: "ごめんなさいが言えなくて..." },
    { title: "冷たい肌触り", artist: "Silentdream" },
  ];
  assert.deepEqual(
    filterRelevantSearchResults("冷たいな - You're cold", tracks),
    [tracks[3]],
  );
});

test("supports Cyrillic queries", () => {
  const tracks = [
    { title: "Звезда по имени Солнце", artist: "Кино" },
    { title: "Star Called Sun", artist: "Kino" },
  ];
  assert.deepEqual(filterRelevantSearchResults("Звезда по имени Солнце", tracks), [tracks[0]]);
});

test("supports Arabic and Greek queries", () => {
  const arabic = [{ title: "أحبك", artist: "فيروز" }, { title: "I Love You", artist: "Fairuz" }];
  const greek = [{ title: "Καλημέρα", artist: "Ελένη" }, { title: "Good Morning", artist: "Eleni" }];
  assert.deepEqual(filterRelevantSearchResults("أحبك", arabic), [arabic[0]]);
  assert.deepEqual(filterRelevantSearchResults("Καλημέρα", greek), [greek[0]]);
});

test("leaves ordinary Latin searches unchanged", () => {
  const tracks = [{ title: "Daft Punk", artist: "One More Time" }];
  assert.deepEqual(filterRelevantSearchResults("Daft Punk", tracks), tracks);
});
