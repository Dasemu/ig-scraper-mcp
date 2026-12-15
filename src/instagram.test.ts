import { test } from "node:test";
import assert from "node:assert/strict";
import { mediaKind, normalizeMedia, normalizeUsername, parsePostRef, pkToShortcode, shortcodeToPk } from "./instagram.js";

test("shortcode <-> pk", () => {
  assert.equal(shortcodeToPk("B"), "1");
  assert.equal(shortcodeToPk("BA"), "64");
  const pk = "3141592653589793238";
  assert.equal(shortcodeToPk(pkToShortcode(pk)), pk);
});

test("parsePostRef accepts URLs, shortcodes and ids", () => {
  const code = pkToShortcode("3141592653589793238");
  assert.equal(parsePostRef(`https://www.instagram.com/p/${code}/?img_index=1`), "3141592653589793238");
  assert.equal(parsePostRef(`https://instagram.com/reel/${code}`), "3141592653589793238");
  assert.equal(parsePostRef(`https://www.instagram.com/someone/reel/${code}/`), "3141592653589793238");
  assert.equal(parsePostRef(code), "3141592653589793238");
  assert.equal(parsePostRef("3141592653589793238_12345"), "3141592653589793238");
  assert.throws(() => parsePostRef("not a post!"));
});

test("normalizeUsername", () => {
  assert.equal(normalizeUsername("@Some.User_1"), "some.user_1");
  assert.equal(normalizeUsername("https://www.instagram.com/some.user/"), "some.user");
  assert.throws(() => normalizeUsername("bad user"));
});

test("normalizeMedia handles carousels and reels", () => {
  const carousel = normalizeMedia({
    pk: "10",
    code: "abc",
    media_type: 8,
    taken_at: 0,
    user: { username: "u" },
    carousel_media: [
      { media_type: 1, image_versions2: { candidates: [{ url: "small", width: 100 }, { url: "big", width: 1080 }] } },
      { media_type: 2, video_versions: [{ url: "vid", width: 720 }], image_versions2: { candidates: [{ url: "cover", width: 720 }] } },
    ],
  });
  assert.equal(carousel.kind, "carousel");
  assert.equal(carousel.url, "https://www.instagram.com/p/abc/");
  assert.deepEqual(
    carousel.media.map((m) => [m.type, m.url, m.coverUrl]),
    [
      ["image", "big", undefined],
      ["video", "vid", "cover"],
    ],
  );
  assert.equal(mediaKind({ media_type: 2, product_type: "clips" }), "reel");
  // Grid listings (reels tab) carry only the cover of a video.
  const gridReel = normalizeMedia({ pk: "2", code: "y", media_type: 2, product_type: "clips", image_versions2: { candidates: [{ url: "c", width: 1 }] } });
  assert.deepEqual(gridReel.media, [{ index: 0, type: "video", url: null, coverUrl: "c" }]);
  assert.equal(normalizeMedia({ pk: "1", code: "x", media_type: 2, product_type: "clips" }).url, "https://www.instagram.com/reel/x/");
});
