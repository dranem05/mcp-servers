import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FINISH_RESERVE_MS,
  MIN_CHUNK_MS,
  parseZonedDateTime,
  receivedFromRange,
  storedMismatches,
  tagsLength,
  UPLOAD_BUDGET_MS,
  UploadBudget,
} from "./video-upload.js";
import { redact } from "./http.js";

test("tag length counts separators and 2 extra for a tag with a space", () => {
  assert.equal(tagsLength([]), 0);
  assert.equal(tagsLength(["a"]), 1);
  assert.equal(tagsLength(["ab", "cd"]), 5);
  assert.equal(tagsLength(["two words"]), 11);
});

test("publish times need a timezone and a real calendar date", () => {
  assert.equal(parseZonedDateTime("2030-01-02T15:00:00-05:00"), Date.parse("2030-01-02T20:00:00Z"));
  assert.equal(parseZonedDateTime("2030-01-02T15:00Z"), Date.parse("2030-01-02T15:00:00Z"));
  assert.equal(parseZonedDateTime("2030-01-02T15:00:00"), undefined);
  assert.equal(parseZonedDateTime("2030-02-29T15:00:00Z"), undefined);
  assert.equal(parseZonedDateTime("2032-02-29T15:00:00Z"), Date.parse("2032-02-29T15:00:00Z"));
  assert.equal(parseZonedDateTime("2030-01-02T24:00:00Z"), undefined);
});

test("a 308's Range header gives the count of bytes Google holds", () => {
  assert.equal(receivedFromRange(null), 0);
  assert.equal(receivedFromRange("bytes=0-1048575"), 1048576);
  assert.equal(receivedFromRange("bytes=5-10"), undefined);
  assert.equal(receivedFromRange("garbage"), undefined);
});

test("the budget refuses a chunk with too little time left or one the last chunk's pace says won't fit", () => {
  let t = 0;
  const budget = new UploadBudget(() => t);
  assert.equal(budget.chunkTimeout(undefined), UPLOAD_BUDGET_MS - FINISH_RESERVE_MS);
  t = UPLOAD_BUDGET_MS - FINISH_RESERVE_MS - MIN_CHUNK_MS + 1;
  assert.equal(budget.chunkTimeout(undefined), undefined);
  t = 10_000;
  assert.equal(budget.chunkTimeout(20_000), UPLOAD_BUDGET_MS - FINISH_RESERVE_MS - 10_000);
  assert.equal(budget.chunkTimeout(30_000), undefined);
  t = 0.5;
  assert.ok(Number.isInteger(budget.requestTimeout(10_000)), "whole milliseconds, as AbortSignal.timeout requires");
});

test("stored-versus-requested comparison names each difference and ignores format-only ones", () => {
  const requested = { title: "t", privacyStatus: "public", selfDeclaredMadeForKids: false };
  assert.deepEqual(storedMismatches(requested, { videoId: "x", privacyStatus: "public" }), []);
  assert.equal(storedMismatches(requested, { videoId: "x", privacyStatus: "private" }).length, 1);
  assert.match(storedMismatches(requested, { videoId: "x" })[0], /unconfirmed/);
  const scheduled = { ...requested, privacyStatus: "private", publishAt: "2030-01-02T20:00:00.000Z" };
  assert.deepEqual(storedMismatches(scheduled, { videoId: "x", privacyStatus: "private", publishAt: "2030-01-02T20:00:00Z" }), []);
  assert.match(storedMismatches(scheduled, { videoId: "x", privacyStatus: "private", publishAt: "2030-01-03T20:00:00Z" })[0], /not 2030-01-02/);
});

test("redaction removes known secrets, bearer credentials and upload ids", () => {
  const out = redact("a SECRET-VALUE-1 b Bearer abc.def-123 c ?upload_id=xyz&x=1 d upload_id%3Dqrs", ["SECRET-VALUE-1"]);
  assert.equal(out, "a [redacted] b Bearer [redacted] c ?upload_id=[redacted]&x=1 d upload_id%3D[redacted]");
});
