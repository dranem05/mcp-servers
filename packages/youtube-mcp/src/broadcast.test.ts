import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { assertBroadcastId, assertChannelId, buildLatencyUpdate, liveChatIdOf } from "./broadcast.js";

// The fixture follows the shape of a liveBroadcasts.list(part=snippet,
// contentDetails,status) response, with made-up IDs and text: a ready
// broadcast carrying both deprecated flags next to their replacements, a
// live one, a created one with captions and a stream delay, and a completed
// one with no live chat.
const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, "..", "src", "__fixtures__", "live-broadcasts-list-response.json");
const loadItems = () => JSON.parse(readFileSync(fixturePath, "utf-8")).items;
const byId = (id: string) => loadItems().find((b: { id: string }) => b.id === id);

const READY = "CCCCCCCCCC3";
const LIVE = "DDDDDDDDDD4";
const CAPTIONED = "EEEEEEEEEE5";
const COMPLETE = "FFFFFFFFFF6";

// Serialize/parse round trip: compare what actually goes on the wire.
const wire = (v: unknown): any => JSON.parse(JSON.stringify(v));

test("latency change sends only contentDetails; every other contentDetails field is byte-identical", () => {
  const original = byId(READY);
  const { part, requestBody } = wire(buildLatencyUpdate(original, "low"));

  assert.deepEqual(part, ["contentDetails"]);
  assert.deepEqual(Object.keys(requestBody).sort(), ["contentDetails", "id"]);
  assert.equal(requestBody.id, READY);

  const sent = requestBody.contentDetails;
  const before = original.contentDetails;
  assert.equal(sent.latencyPreference, "low");

  // The deprecated mirror flags are the only other permitted differences.
  const adjusted = ["latencyPreference", "enableLowLatency", "enableClosedCaptions"];
  let compared = 0;
  for (const key of Object.keys(before)) {
    if (adjusted.includes(key)) continue;
    assert.equal(JSON.stringify(sent[key]), JSON.stringify(before[key]), `contentDetails.${key} must be carried over verbatim`);
    compared++;
  }
  assert.ok(compared >= 10, `expected the untouched fields to be compared, compared ${compared}`);

  // The fields the API requires on every contentDetails update.
  assert.equal(sent.monitorStream.enableMonitorStream, true);
  assert.equal(sent.monitorStream.broadcastStreamDelayMs, 0);
  // Fields whose omission would change the broadcast.
  assert.equal(sent.closedCaptionsType, "closedCaptionsDisabled");
  assert.equal(sent.enableEmbed, false);
  assert.equal(sent.enableDvr, false);
  assert.equal(sent.enableAutoStart, true);
});

test("the deprecated enableLowLatency flag is kept consistent with the new latency", () => {
  assert.equal(buildLatencyUpdate(byId(READY), "low").requestBody.contentDetails!.enableLowLatency, true);

  const fromLow = byId(READY);
  fromLow.contentDetails.latencyPreference = "low";
  fromLow.contentDetails.enableLowLatency = true;
  assert.equal(buildLatencyUpdate(fromLow, "normal").requestBody.contentDetails!.enableLowLatency, false);

  const ultra = buildLatencyUpdate(byId(READY), "ultraLow").requestBody.contentDetails!;
  assert.ok(!("enableLowLatency" in ultra), "ultraLow requires enableLowLatency to be omitted");
  assert.equal(ultra.latencyPreference, "ultraLow");
});

test("enableLowLatency is not invented when the broadcast did not have it", () => {
  const original = byId(READY);
  delete original.contentDetails.enableLowLatency;
  const sent = buildLatencyUpdate(original, "low").requestBody.contentDetails!;
  assert.ok(!("enableLowLatency" in sent));
});

test("the deprecated enableClosedCaptions flag is dropped when closedCaptionsType carries the setting, kept otherwise", () => {
  const sent = buildLatencyUpdate(byId(READY), "low").requestBody.contentDetails!;
  assert.ok(!("enableClosedCaptions" in sent));
  assert.equal(sent.closedCaptionsType, "closedCaptionsDisabled");

  const legacyOnly = byId(READY);
  delete legacyOnly.contentDetails.closedCaptionsType;
  const legacySent = buildLatencyUpdate(legacyOnly, "low").requestBody.contentDetails!;
  assert.equal(legacySent.enableClosedCaptions, false);
});

test("buildLatencyUpdate does not mutate its input", () => {
  const original = byId(READY);
  const before = JSON.stringify(original);
  buildLatencyUpdate(original, "ultraLow");
  assert.equal(JSON.stringify(original), before);
});

// --- Guards: each must throw before a request is built. ---

test("guard: unknown latency value", () => {
  assert.throws(() => buildLatencyUpdate(byId(READY), "fast"), /latencyPreference must be one of/);
  assert.throws(() => buildLatencyUpdate(byId(READY), "Low"), /latencyPreference must be one of/);
});

test("guard: a broadcast that is live or complete is refused (latency is locked once testing starts)", () => {
  assert.throws(() => buildLatencyUpdate(byId(LIVE), "low"), /lifecycle state live/);
  assert.throws(() => buildLatencyUpdate(byId(COMPLETE), "normal"), /lifecycle state complete/);
  for (const state of ["testing", "testStarting", "liveStarting", "revoked"]) {
    const b = byId(READY);
    b.status.lifeCycleStatus = state;
    assert.throws(() => buildLatencyUpdate(b, "low"), new RegExp(`lifecycle state ${state}`));
  }
});

test("guard: a broadcast with no status is refused rather than assumed editable", () => {
  const b = byId(READY);
  delete b.status;
  assert.throws(() => buildLatencyUpdate(b, "low"), /lifecycle state unknown/);
});

test("guard: low or ultraLow with a nonzero stream delay", () => {
  assert.throws(() => buildLatencyUpdate(byId(CAPTIONED), "low"), /30000 ms stream delay/);
  assert.throws(() => buildLatencyUpdate(byId(CAPTIONED), "ultraLow"), /stream delay/);
});

test("guard: ultraLow with closed captions on", () => {
  const b = byId(CAPTIONED);
  b.contentDetails.monitorStream.broadcastStreamDelayMs = 0;
  assert.throws(() => buildLatencyUpdate(b, "ultraLow"), /closed captions/);
  assert.doesNotThrow(() => buildLatencyUpdate(b, "low"));
});

test("guard: missing contentDetails or monitorStream", () => {
  const noCd = byId(READY);
  delete noCd.contentDetails;
  assert.throws(() => buildLatencyUpdate(noCd, "low"), /no contentDetails/);

  const noMonitor = byId(READY);
  delete noMonitor.contentDetails.monitorStream;
  assert.throws(() => buildLatencyUpdate(noMonitor, "low"), /enableMonitorStream/);
});

test("liveChatIdOf returns the bound chat and fails clearly when there is none", () => {
  assert.equal(liveChatIdOf(byId(READY)), "PLACEHOLDER_LIVE_CHAT_ID_READY");
  assert.throws(() => liveChatIdOf(byId(COMPLETE)), /has no live chat ID \(lifecycle state: complete\)/);
});

test("guard: channel IDs", () => {
  assert.doesNotThrow(() => assertChannelId("UCaaaaaaaaaaaaaaaaaaaaaa"));
  assert.doesNotThrow(() => assertChannelId("UC-_bB0123456789abcdefgh"));
  for (const bad of ["", "@somehandle", "UCshort", "XXaaaaaaaaaaaaaaaaaaaaaa", "UCaaaaaaaaaaaaaaaaaaaaaaa", "https://www.youtube.com/channel/UCaaaaaaaaaaaaaaaaaaaaaa"]) {
    assert.throws(() => assertChannelId(bad), /channelId must be a YouTube channel ID/, bad);
  }
});

test("guard: broadcast IDs", () => {
  assert.doesNotThrow(() => assertBroadcastId(READY));
  assert.throws(() => assertBroadcastId("not-an-id"), /broadcastId must be an 11-character/);
});
