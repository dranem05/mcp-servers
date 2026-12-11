import { test } from "node:test";
import assert from "node:assert/strict";
import {
  countHashtags,
  countMentions,
  MIN_REQUEST_MS,
  PUBLISH_BUDGET_MS,
  PUBLISH_POST_TIMEOUT_MS,
  PUBLISH_RESERVE_MS,
  PublishBudget,
  textLength,
  validateCaption,
  validateImageUrl,
} from "./publish.js";

test("lengths count UTF-16 code units, so an emoji counts as 2", () => {
  assert.equal(textLength("abc"), 3);
  assert.equal(textLength("😀"), 2);
  assert.equal(textLength("é"), 1);
});

test("a # or @ followed by a non-space character counts; bare and doubled ones do not count twice", () => {
  assert.equal(countHashtags("#a #b # c ## #"), 2);
  assert.equal(countHashtags("##tag C# x#y #1"), 3);
  assert.equal(countMentions("@a @b @ c @@d"), 3);
  assert.equal(countMentions("mail me at name@example.com"), 1);
});

test("the fullwidth ＃ and ＠ count like # and @", () => {
  assert.equal(countHashtags("＃a ＃b ＃ c #＃d"), 3);
  assert.equal(countMentions("＠a ＠ b @＠c"), 2);
});

test("image_url must be a well-formed https URL with no surrounding whitespace", () => {
  validateImageUrl("https://example.com/a.jpg?x=1");
  for (const bad of ["http://example.com/a.jpg", "example.com/a.jpg", "", "https://example.com/a.jpg\n", "javascript:alert(1)"]) {
    assert.throws(() => validateImageUrl(bad), /Nothing was sent/, bad);
  }
});

test("image_url with whitespace, a control or invisible format character anywhere, or credentials is refused", () => {
  const bad = [
    "https://exa\tmple.com/a.jpg",
    "https://example.com/a\n.jpg",
    "https://example.com/a\r.jpg",
    "https://example.com/a b.jpg",
    "https://example.com/a b.jpg",
    "https://example.com/a b.jpg",
    "https://example.com/a\u0000b.jpg",
    "https://example.com/a\u007Fb.jpg",
    "https://example.com/a\u0085b.jpg",
    "https://exa­mple.com/a.jpg",
    "https://example.com/a​b.jpg",
    "https://example.com/a‮b.jpg",
  ];
  for (const url of bad) {
    assert.throws(() => validateImageUrl(url), /whitespace or control character.*Nothing was sent/, JSON.stringify(url));
  }
  for (const url of ["https://user:secret@example.com/a.jpg", "https://user@example.com/a.jpg", "https://:secret@example.com/a.jpg"]) {
    assert.throws(() => validateImageUrl(url), /user name or password.*Nothing was sent/, url);
  }
  validateImageUrl("https://example.com/path%20with%20escapes/a.jpg");
});

test("a caption with emoji and newlines within the limits passes", () => {
  validateCaption("Line one\n😀 #tag @someone • done");
});

test("the publish budget ends well inside a 60 s client timeout and keeps the publish request's timeout whole", () => {
  assert.ok(PUBLISH_BUDGET_MS <= 45_000);
  assert.ok(PUBLISH_RESERVE_MS >= PUBLISH_POST_TIMEOUT_MS);
});

test("PublishBudget cuts each request to the time left before the publish reserve, and refuses to start one with too little", () => {
  let now = 1_000;
  const b = new PublishBudget(() => now);
  const window = PUBLISH_BUDGET_MS - PUBLISH_RESERVE_MS;
  assert.equal(b.beforePublish(), window);
  assert.equal(b.requestTimeout(5_000), 5_000);
  now += window - 3_000;
  assert.equal(b.requestTimeout(5_000), 3_000);
  assert.equal(b.canWait(2_000), false, "a 2 s wait would leave 1 s, under MIN_REQUEST_MS");
  assert.equal(b.canWait(1_000), true);
  now += 3_000 - MIN_REQUEST_MS + 1;
  assert.equal(b.requestTimeout(5_000), undefined);
  assert.equal(b.canPublish(), true);
  now += MIN_REQUEST_MS;
  assert.equal(b.canPublish(), false);
  assert.equal(b.remaining(), PUBLISH_RESERVE_MS - 1);
});

test("PublishBudget returns whole-millisecond timeouts on a fractional clock", () => {
  let now = 1_000.25;
  const b = new PublishBudget(() => now);
  const window = PUBLISH_BUDGET_MS - PUBLISH_RESERVE_MS;
  now += window - 4_977.4;
  const t = b.requestTimeout(5_000);
  assert.equal(t, 4_977);
  assert.ok(Number.isInteger(t));
  now += 4_977.4 - MIN_REQUEST_MS + 0.5;
  assert.equal(b.requestTimeout(5_000), undefined, "under MIN_REQUEST_MS is still refused, not rounded up");
});
