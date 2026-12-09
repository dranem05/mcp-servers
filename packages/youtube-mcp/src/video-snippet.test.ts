import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { buildUpdatedSnippet, MAX_DESCRIPTION_LENGTH } from "./video-snippet.js";
import { omittedFieldResetWarnings } from "./video-metadata.js";

// The fixture is captured (with identifying values replaced by placeholders)
// from a real videos.list(part=snippet,status,localizations) response, so
// this test exercises the actual shape the API returns, not a hand-guessed
// one. It lives under src/ (not dist/) even though this compiled test runs
// from dist/, since tsc only compiles .ts files and leaves the JSON fixture
// where it is.
const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, "..", "src", "__fixtures__", "videos-list-response.json");
const fixture = JSON.parse(readFileSync(fixturePath, "utf-8"));
const originalSnippet = fixture.items[0].snippet;

test("buildUpdatedSnippet changes only description; every other field is preserved verbatim", () => {
  const newDescription = "Brand new description text, replacing the old one entirely.";
  const updated = buildUpdatedSnippet(originalSnippet, newDescription);

  // The thing that must change.
  assert.equal(updated.description, newDescription);
  assert.notEqual(updated.description, originalSnippet.description);

  // The things that must NOT change — this is the assertion that matters.
  // A test that only checks the description changed would pass even if the
  // merge silently dropped title/categoryId/tags/defaultLanguage.
  assert.equal(updated.title, originalSnippet.title);
  assert.equal(updated.categoryId, originalSnippet.categoryId);
  assert.deepEqual(updated.tags, originalSnippet.tags);
  assert.equal(updated.defaultLanguage, originalSnippet.defaultLanguage);
  assert.equal(updated.defaultAudioLanguage, originalSnippet.defaultAudioLanguage);
  assert.equal(updated.channelId, originalSnippet.channelId);
  assert.equal(updated.channelTitle, originalSnippet.channelTitle);
  assert.equal(updated.publishedAt, originalSnippet.publishedAt);
  assert.deepEqual(updated.thumbnails, originalSnippet.thumbnails);
  assert.deepEqual(updated.localized, originalSnippet.localized);
});

test("buildUpdatedSnippet does not mutate its input", () => {
  const before = JSON.parse(JSON.stringify(originalSnippet));
  buildUpdatedSnippet(originalSnippet, "some other new description");
  assert.deepEqual(originalSnippet, before);
});

test("buildUpdatedSnippet works when the original snippet has no tags array (real videos can lack one)", () => {
  // Delete the key rather than setting it to undefined: `{...snippet, tags:
  // undefined}` still HAS a `tags` property, so asserting it comes back
  // undefined would pass even on a merge that dropped every field. The
  // absent-key case is the one a real untagged video produces.
  const noTagsSnippet = { ...originalSnippet };
  delete noTagsSnippet.tags;

  const updated = buildUpdatedSnippet(noTagsSnippet, "new description");
  assert.ok(!("tags" in updated), "an absent tags key must stay absent, not become null");
  assert.equal(updated.title, originalSnippet.title);
});

test("MAX_DESCRIPTION_LENGTH matches YouTube's documented cap", () => {
  assert.equal(MAX_DESCRIPTION_LENGTH, 5000);
});

// youtube_video_update_description sends the merged snippet as part=snippet,
// so it shares the defaultAudioLanguage reset exposure.
const descriptionRequest = (snippet: typeof originalSnippet) => ({
  part: ["snippet"],
  requestBody: { id: "PLACEHOLDER_VIDEO_ID", snippet: buildUpdatedSnippet(snippet, "new description") },
});

test("description update: no reset warning when the read returned defaultAudioLanguage", () => {
  assert.deepEqual(omittedFieldResetWarnings(descriptionRequest(originalSnippet)), []);
});

test("description update: reset warning when the read lacked defaultAudioLanguage", () => {
  const noAudioLanguage = { ...originalSnippet };
  delete noAudioLanguage.defaultAudioLanguage;
  const warnings = omittedFieldResetWarnings(descriptionRequest(noAudioLanguage));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /snippet\.defaultAudioLanguage .* reset it to "en-US"/);
});
