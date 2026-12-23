import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  assertVideoId,
  buildMetadataUpdate,
  buildPublishTimeUpdate,
  MetadataChanges,
  omittedFieldResetWarnings,
  recordingDateForRequest,
  summarizeVideo,
  validateMetadataChanges,
} from "./video-metadata.js";

// The fixture follows the shape of a videos.list(part=snippet,status,
// recordingDetails,liveStreamingDetails,contentDetails) response, with
// made-up IDs and text. The first video's description and tags carry
// characters that a careless copy or normalization would damage: zero-width
// space and joiner, trailing spaces, a no-break space, a tab, RTL/LTR marks,
// a combining accent and a surrogate-pair emoji. The second video is a
// private upload with a scheduled publishAt.
const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, "..", "src", "__fixtures__", "videos-list-metadata-response.json");
const loadFixture = () => JSON.parse(readFileSync(fixturePath, "utf-8"));
const fixture = loadFixture();
const liveVideo = fixture.items[0];
const scheduledVideo = fixture.items[1];

// A video whose recordingDetails still carries the deprecated location
// fields from before YouTube retired them. Made-up ids and place.
const legacyLocationPath = join(here, "..", "src", "__fixtures__", "videos-list-legacy-location-response.json");
const loadLegacyLocationVideo = () => JSON.parse(readFileSync(legacyLocationPath, "utf-8")).items[0];

const STATUS_OUTPUT_ONLY = ["uploadStatus", "failureReason", "rejectionReason", "madeForKids"];

// What the request actually puts on the wire: the body is JSON-serialized,
// so compare after a serialize/parse round trip, not just in memory.
function wire(value: unknown): any {
  return JSON.parse(JSON.stringify(value));
}

// Asserts that `sent` equals `original` on every key except `changed`, with
// each value byte-identical as serialized JSON, and that no key was added
// or dropped beyond `changed` and `stripped`.
function assertOnlyChanged(
  sent: Record<string, unknown>,
  original: Record<string, unknown>,
  changed: string[],
  stripped: string[] = []
): void {
  const expectedKeys = new Set(Object.keys(original).filter((k) => !stripped.includes(k)));
  for (const k of changed) expectedKeys.add(k);
  assert.deepEqual(new Set(Object.keys(sent)), expectedKeys, "key set of the sent part");
  let compared = 0;
  for (const key of Object.keys(sent)) {
    if (changed.includes(key)) continue;
    assert.equal(JSON.stringify(sent[key]), JSON.stringify(original[key]), `field ${key} must be carried over verbatim`);
    compared++;
  }
  // Guard against a vacuous pass: there must be untouched fields to compare.
  assert.ok(compared >= 1, "expected at least one untouched field to compare");
}

test("fixture really contains the unusual characters the byte-identity tests rely on", () => {
  const d: string = liveVideo.snippet.description;
  for (const ch of ["​", "‍", " ", "‏", "‎", "́", "\t", "🎙"]) {
    assert.ok(d.includes(ch), `description should contain U+${ch.codePointAt(0)!.toString(16)}`);
  }
  assert.match(d, / {3}\n/, "description should contain trailing spaces before a newline");
});

test("title-only change sends only snippet; every other snippet field is byte-identical, description included", () => {
  const original = loadFixture().items[0];
  const { part, requestBody } = wire(buildMetadataUpdate(original, { title: "A brand new title" }));

  assert.deepEqual(part, ["snippet"]);
  assert.deepEqual(Object.keys(requestBody).sort(), ["id", "snippet"]);
  assert.equal(requestBody.id, original.id);
  assert.equal(requestBody.snippet.title, "A brand new title");
  assertOnlyChanged(requestBody.snippet, original.snippet, ["title"]);

  // The description is the field most at risk; check it at the byte level.
  assert.ok(
    Buffer.from(requestBody.snippet.description, "utf8").equals(Buffer.from(original.snippet.description, "utf8")),
    "description bytes must be identical"
  );
  assert.deepEqual(requestBody.snippet.tags, original.snippet.tags);
});

test("categoryId-only change sends only snippet and leaves title and description untouched", () => {
  const original = loadFixture().items[0];
  const { part, requestBody } = wire(buildMetadataUpdate(original, { categoryId: "22" }));
  assert.deepEqual(part, ["snippet"]);
  assert.equal(requestBody.snippet.categoryId, "22");
  assertOnlyChanged(requestBody.snippet, original.snippet, ["categoryId"]);
});

test("privacyStatus-only change sends only status; writable status fields carried over, output-only ones left out", () => {
  const original = loadFixture().items[0];
  const { part, requestBody } = wire(buildMetadataUpdate(original, { privacyStatus: "public" }));

  assert.deepEqual(part, ["status"]);
  assert.deepEqual(Object.keys(requestBody).sort(), ["id", "status"]);
  assert.equal(requestBody.status.privacyStatus, "public");
  assertOnlyChanged(requestBody.status, original.status, ["privacyStatus"], STATUS_OUTPUT_ONLY);

  // The fields videos.update resets when omitted must be present with their
  // current (non-default) values.
  assert.equal(requestBody.status.license, "creativeCommon");
  assert.equal(requestBody.status.embeddable, false);
  assert.equal(requestBody.status.publicStatsViewable, false);
  for (const k of STATUS_OUTPUT_ONLY) assert.ok(!(k in requestBody.status), `${k} is output-only and must not be sent`);
});

test("selfDeclaredMadeForKids-only change sends only status", () => {
  const original = loadFixture().items[0];
  const { part, requestBody } = wire(buildMetadataUpdate(original, { selfDeclaredMadeForKids: true }));
  assert.deepEqual(part, ["status"]);
  assert.equal(requestBody.status.selfDeclaredMadeForKids, true);
  assertOnlyChanged(requestBody.status, original.status, ["selfDeclaredMadeForKids"], STATUS_OUTPUT_ONLY);
});

test("a status change on a scheduled video re-sends publishAt with the current private status", () => {
  const original = loadFixture().items[1];
  const { requestBody } = wire(buildMetadataUpdate(original, { selfDeclaredMadeForKids: true }));
  assert.equal(requestBody.status.publishAt, original.status.publishAt);
  assert.equal(requestBody.status.privacyStatus, "private");
  assertOnlyChanged(requestBody.status, original.status, ["selfDeclaredMadeForKids"], STATUS_OUTPUT_ONLY);
});

test("recordingDate-only change sends only recordingDetails", () => {
  const original = loadFixture().items[0];
  const { part, requestBody } = wire(buildMetadataUpdate(original, { recordingDate: "2026-01-20T09:30:00.000Z" }));
  assert.deepEqual(part, ["recordingDetails"]);
  assert.deepEqual(Object.keys(requestBody).sort(), ["id", "recordingDetails"]);
  assert.deepEqual(requestBody.recordingDetails, { recordingDate: "2026-01-20T00:00:00Z" });
});

test("deprecated location fields on the read are not re-sent; recordingDate is", () => {
  const original = loadLegacyLocationVideo();
  assert.ok("location" in original.recordingDetails, "fixture precondition: location present");
  assert.ok("locationDescription" in original.recordingDetails, "fixture precondition: locationDescription present");
  const { part, requestBody } = wire(buildMetadataUpdate(original, { recordingDate: "2026-01-20" }));
  assert.deepEqual(part, ["recordingDetails"]);
  assert.deepEqual(requestBody.recordingDetails, { recordingDate: "2026-01-20T00:00:00Z" });
  assert.ok("location" in original.recordingDetails, "the read object is not mutated");
});

test("recordingDate on a video with no recordingDetails builds the part from scratch", () => {
  const original = loadFixture().items[1];
  assert.ok(!("recordingDetails" in original), "fixture precondition: no recordingDetails");
  const { part, requestBody } = buildMetadataUpdate(original, { recordingDate: "2026-01-20T09:30:00Z" });
  assert.deepEqual(part, ["recordingDetails"]);
  assert.deepEqual(requestBody.recordingDetails, { recordingDate: "2026-01-20T00:00:00Z" });
});

test("changes spanning two parts send exactly those two, each otherwise verbatim", () => {
  const original = loadFixture().items[0];
  const { part, requestBody } = wire(buildMetadataUpdate(original, { title: "New", privacyStatus: "private" }));
  assert.deepEqual(part, ["snippet", "status"]);
  assertOnlyChanged(requestBody.snippet, original.snippet, ["title"]);
  assertOnlyChanged(requestBody.status, original.status, ["privacyStatus"], STATUS_OUTPUT_ONLY);
  assert.ok(!("recordingDetails" in requestBody));
});

test("buildMetadataUpdate does not mutate its input", () => {
  const original = loadFixture().items[0];
  const before = JSON.stringify(original);
  buildMetadataUpdate(original, { title: "x", privacyStatus: "public", recordingDate: "2026-01-20T09:30:00Z" });
  assert.equal(JSON.stringify(original), before);
});

// --- Guards: each must throw before a request is built. ---

const rejects = (changes: MetadataChanges, pattern: RegExp) => {
  assert.throws(() => validateMetadataChanges(changes), pattern);
  assert.throws(() => buildMetadataUpdate(liveVideo, changes), pattern);
};

test("guard: no fields passed", () => rejects({}, /at least one field/));
test("guard: empty title", () => rejects({ title: "" }, /empty/));
test("guard: whitespace-only title", () => rejects({ title: "  \t  " }, /empty/));
test("guard: title over 100 characters", () => rejects({ title: "x".repeat(101) }, /101 characters/));
test("guard: title containing <", () => rejects({ title: "a <b> title" }, /'<' or '>'/));
test("guard: title containing >", () => rejects({ title: "arrow -> title" }, /'<' or '>'/));
test("guard: unknown privacyStatus", () =>
  rejects({ privacyStatus: "hidden" as unknown as MetadataChanges["privacyStatus"] }, /privacyStatus must be one of/));
test("guard: non-numeric categoryId", () => rejects({ categoryId: "People & Blogs" }, /categoryId/));
test("guard: recordingDate as a malformed bare date", () => {
  for (const d of ["2026-1-20", "2026-13-01", "2026-02-30", "20260120", "2026-01-20T"]) {
    rejects({ recordingDate: d }, /recordingDate/);
  }
});
test("guard: recordingDate without a timezone", () => rejects({ recordingDate: "2026-01-20T09:30:00" }, /recordingDate/));
test("guard: recordingDate on an impossible day", () => rejects({ recordingDate: "2026-02-30T00:00:00Z" }, /recordingDate/));
test("guard: recordingDate with an impossible hour", () => rejects({ recordingDate: "2026-01-20T25:00:00Z" }, /recordingDate/));
test("guard: recordingDate with an out-of-range offset", () => {
  for (const d of ["2026-01-20T09:30:00+15:00", "2026-01-20T09:30:00-15:00", "2026-01-20T09:30:00+05:60", "2026-01-20T09:30:00+99:00"]) {
    rejects({ recordingDate: d }, /recordingDate/);
  }
});
test("guard: recordingDate free text", () => rejects({ recordingDate: "last Tuesday" }, /recordingDate/));

test("title limit counts characters, not UTF-16 units: 100 emoji pass, 101 fail", () => {
  assert.doesNotThrow(() => validateMetadataChanges({ title: "🎙".repeat(100) }));
  assert.throws(() => validateMetadataChanges({ title: "🎙".repeat(101) }), /101 characters/);
});

test("accepted recordingDate forms", () => {
  for (const d of ["2026-01-20", "2024-02-29", "2026-01-20T09:30:00.000Z", "2026-01-20T09:30:00Z", "2026-01-20T09:30Z", "2024-02-29T00:00:00+05:30", "2026-01-20T09:30:00+14:00", "2026-01-20T09:30:00-12:00", "2026-01-20T09:30:00+05:45"]) {
    assert.doesNotThrow(() => validateMetadataChanges({ recordingDate: d }), d);
  }
});

test("guard: moving a scheduled video to public or unlisted is refused", () => {
  for (const privacyStatus of ["public", "unlisted"] as const) {
    assert.throws(() => buildMetadataUpdate(scheduledVideo, { privacyStatus }), /scheduled to publish/);
  }
  assert.doesNotThrow(() => buildMetadataUpdate(scheduledVideo, { privacyStatus: "private" }));
});

test("guard: a snippet change on a video with no snippet is refused", () => {
  const { snippet: _drop, ...noSnippet } = loadFixture().items[0];
  assert.throws(() => buildMetadataUpdate(noSnippet, { title: "x" }), /no snippet/);
});

test("guard: malformed video IDs", () => {
  for (const id of ["", "short", "AAAAAAAAAA1x", "https://youtu.be/AAAAAAAAAA1", "AAAAAAAAA 1"]) {
    assert.throws(() => assertVideoId("videoId", id), /11-character/, id);
  }
  assert.doesNotThrow(() => assertVideoId("videoId", "AAAAAAAAAA1"));
  assert.doesNotThrow(() => assertVideoId("videoId", "a-b_c-d_e-F"));
});

test("summarizeVideo reports the read-back fields and the description length, not its text", () => {
  const summary = summarizeVideo(liveVideo);
  assert.equal(summary.videoId, "AAAAAAAAAA1");
  assert.equal(summary.channelId, "UCaaaaaaaaaaaaaaaaaaaaaa");
  assert.equal(summary.title, "Placeholder Stream Title");
  assert.equal(summary.descriptionLength, [...liveVideo.snippet.description].length);
  assert.ok(!("description" in summary));
  assert.equal(summary.privacyStatus, "unlisted");
  assert.equal(summary.categoryId, "27");
  assert.equal(summary.selfDeclaredMadeForKids, false);
  assert.equal(summary.madeForKids, false);
  assert.equal(summary.recordingDate, "2026-01-15T00:00:00Z");
  assert.deepEqual(summary.liveStreamingDetails, {
    scheduledStartTime: "2026-02-01T18:00:00Z",
    scheduledEndTime: undefined,
    actualStartTime: undefined,
    actualEndTime: undefined,
    activeLiveChatId: "PLACEHOLDER_LIVE_CHAT_ID_A",
  });

  const scheduled = summarizeVideo(scheduledVideo);
  assert.equal(scheduled.publishAt, "2026-03-01T15:00:00Z");
  assert.ok(!("liveStreamingDetails" in scheduled));
});

test("recordingDate is sent as the calendar date written, at midnight UTC, whatever the time and offset", () => {
  assert.equal(recordingDateForRequest("2026-01-20"), "2026-01-20T00:00:00Z");
  assert.equal(recordingDateForRequest("2026-01-20T09:30:00+05:30"), "2026-01-20T00:00:00Z");
  // 21:00 at -05:00 is the next day in UTC; the date written must win.
  assert.equal(recordingDateForRequest("2026-01-31T21:00:00-05:00"), "2026-01-31T00:00:00Z");
  // 01:00 at +09:00 is the previous day in UTC.
  assert.equal(recordingDateForRequest("2026-02-01T01:00:00+09:00"), "2026-02-01T00:00:00Z");
  const shifted = buildMetadataUpdate(loadFixture().items[0], { recordingDate: "2026-01-31T21:00:00-05:00" });
  assert.equal(shifted.requestBody.recordingDetails!.recordingDate, "2026-01-31T00:00:00Z");
  const { requestBody } = buildMetadataUpdate(loadFixture().items[0], { recordingDate: "2026-01-20" });
  assert.equal(requestBody.recordingDetails!.recordingDate, "2026-01-20T00:00:00Z");
});

// --- Reset-on-omit warnings ---

test("reset warnings: none when the read returned every reset-on-omit field of the parts sent", () => {
  const video = loadFixture().items[0];
  assert.deepEqual(omittedFieldResetWarnings(buildMetadataUpdate(video, { title: "x" })), []);
  assert.deepEqual(omittedFieldResetWarnings(buildMetadataUpdate(video, { privacyStatus: "public" })), []);
  assert.deepEqual(omittedFieldResetWarnings(buildMetadataUpdate(video, { recordingDate: "2026-01-20" })), []);
});

test("reset warnings: snippet sent without defaultAudioLanguage warns it resets to en-US", () => {
  const video = loadFixture().items[0];
  delete video.snippet.defaultAudioLanguage;
  const warnings = omittedFieldResetWarnings(buildMetadataUpdate(video, { title: "x" }));
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /snippet\.defaultAudioLanguage .* reset it to "en-US"/);
});

test("reset warnings: status sent without embeddable, publicStatsViewable or license warns for each", () => {
  const video = loadFixture().items[0];
  delete video.status.embeddable;
  delete video.status.publicStatsViewable;
  delete video.status.license;
  const warnings = omittedFieldResetWarnings(buildMetadataUpdate(video, { privacyStatus: "private" }));
  assert.equal(warnings.length, 3);
  assert.match(warnings.join("\n"), /status\.embeddable .* reset it to false/);
  assert.match(warnings.join("\n"), /status\.publicStatsViewable .* reset it to false/);
  assert.match(warnings.join("\n"), /status\.license .* reset it to "youtube"/);
});

test("reset warnings: only parts actually sent are checked", () => {
  const video = loadFixture().items[0];
  delete video.status.license;
  delete video.snippet.defaultAudioLanguage;
  // A recordingDetails-only change sends neither snippet nor status.
  assert.deepEqual(omittedFieldResetWarnings(buildMetadataUpdate(video, { recordingDate: "2026-01-20" })), []);
  // A title change sends snippet only, so the missing license is not reported.
  const titleOnly = omittedFieldResetWarnings(buildMetadataUpdate(video, { title: "x" }));
  assert.equal(titleOnly.length, 1);
  assert.match(titleOnly[0], /defaultAudioLanguage/);
});

test("buildPublishTimeUpdate sets or clears publishAt and re-sends every other writable status field", () => {
  const video = loadFixture().items[1];
  assert.equal(video.status.privacyStatus, "private");
  const set = buildPublishTimeUpdate(video, "2031-01-05T17:00:00.000Z");
  assert.deepEqual(set.part, ["status"]);
  const sent = wire(set.requestBody).status;
  assert.equal(sent.publishAt, "2031-01-05T17:00:00.000Z");
  for (const key of STATUS_OUTPUT_ONLY) assert.ok(!(key in sent), `${key} is output-only and not sent`);
  for (const [key, value] of Object.entries(video.status)) {
    if (key === "publishAt" || STATUS_OUTPUT_ONLY.includes(key)) continue;
    assert.deepEqual(sent[key], value, `${key} is re-sent unchanged`);
  }
  assert.deepEqual(loadFixture().items[1], video, "the input is not mutated");

  // Clearing must put an explicit null on the wire: an omitted publishAt
  // keeps the schedule.
  const cleared = wire(buildPublishTimeUpdate(video, null).requestBody).status;
  assert.ok("publishAt" in cleared);
  assert.equal(cleared.publishAt, null);
});

test("buildPublishTimeUpdate refuses a video that is not private", () => {
  const video = { ...liveVideo, status: { ...liveVideo.status, privacyStatus: "public" } };
  assert.throws(() => buildPublishTimeUpdate(video, "2031-01-05T17:00:00Z"), /applies only to a private video.*set privacyStatus to private/);
  assert.throws(() => buildPublishTimeUpdate(video, null), /no schedule to clear/);
  assert.throws(() => buildPublishTimeUpdate({ id: "AAAAAAAAAA1" }, null), /no status/);
});
