import { test } from "node:test";
import assert from "node:assert/strict";
import { countHashtags, countMentions, textLength, validateCaption, validateImageUrl } from "./publish.js";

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

test("image_url must be a well-formed https URL with no surrounding whitespace", () => {
  validateImageUrl("https://example.com/a.jpg?x=1");
  for (const bad of ["http://example.com/a.jpg", "example.com/a.jpg", "", "https://example.com/a.jpg\n", "javascript:alert(1)"]) {
    assert.throws(() => validateImageUrl(bad), /Nothing was sent/, bad);
  }
});

test("a caption with emoji and newlines within the limits passes", () => {
  validateCaption("Line one\n😀 #tag @someone • done");
});
