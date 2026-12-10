import { test } from "node:test";
import assert from "node:assert/strict";
import { dayRangeToUnix, resolveWeeklyRange, toUnix, withinLagWindow } from "./dates.js";

// 2026-06-15 is a Monday.
const NOW = new Date("2026-06-25T15:00:00Z"); // a Thursday

test("weekly: a non-Monday start is rejected and names that week's Monday", () => {
  assert.throws(() => resolveWeeklyRange("2026-06-17", undefined, NOW), /2026-06-17 is not a Monday \(Monday of that week: 2026-06-15\)/);
});

test("weekly: malformed and impossible dates are rejected", () => {
  assert.throws(() => resolveWeeklyRange("2026-6-15", undefined, NOW), /must be YYYY-MM-DD/);
  assert.throws(() => resolveWeeklyRange("2026-02-30", undefined, NOW), /not a real calendar date/);
  assert.throws(() => resolveWeeklyRange("2026-06-15", "2026-06-31", NOW), /not a real calendar date/);
});

test("weekly: endDate defaults to that week's Sunday for a past week", () => {
  const r = resolveWeeklyRange("2026-06-15", undefined, NOW);
  assert.equal(r.endDate, "2026-06-21");
  assert.equal(r.days, 7);
});

test("weekly: endDate defaults to yesterday when the week is not over", () => {
  const r = resolveWeeklyRange("2026-06-22", undefined, NOW);
  assert.equal(r.endDate, "2026-06-24");
  assert.equal(r.days, 3);
});

test("weekly: a start of today has no complete day yet", () => {
  assert.throws(() => resolveWeeklyRange("2026-06-22", undefined, new Date("2026-06-22T10:00:00Z")), /No complete day/);
});

test("weekly: explicit endDate before the start or in the future is rejected", () => {
  assert.throws(() => resolveWeeklyRange("2026-06-15", "2026-06-14", NOW), /before startMonday/);
  assert.throws(() => resolveWeeklyRange("2026-06-15", "2026-06-26", NOW), /in the future/);
});

test("weekly: since/until cover whole UTC days with an inclusive end", () => {
  const r = resolveWeeklyRange("2026-06-15", undefined, NOW);
  assert.equal(new Date(r.since * 1000).toISOString(), "2026-06-15T00:00:00.000Z");
  assert.equal(new Date(r.until * 1000).toISOString(), "2026-06-21T23:59:59.000Z");
  assert.deepEqual(dayRangeToUnix("2026-06-15", "2026-06-21"), { since: r.since, until: r.until });
});

test("lag window: within 2 days of today", () => {
  assert.equal(withinLagWindow("2026-06-23", NOW), true);
  assert.equal(withinLagWindow("2026-06-22", NOW), false);
});

test("toUnix accepts a date, an ISO date-time with zone, and unix seconds; rejects the rest", () => {
  assert.equal(toUnix("since", "2026-06-15", "start"), Date.parse("2026-06-15T00:00:00Z") / 1000);
  assert.equal(toUnix("until", "2026-06-15", "end"), Date.parse("2026-06-15T23:59:59Z") / 1000);
  assert.equal(toUnix("since", "2026-06-15T09:30:00-04:00", "start"), Date.parse("2026-06-15T13:30:00Z") / 1000);
  assert.equal(toUnix("since", "1781481600", "start"), 1781481600);
  assert.throws(() => toUnix("since", "2026-06-15T09:30", "start"), /since must be/);
  assert.throws(() => toUnix("since", "last week", "start"), /since must be/);
});

test("toUnix rejects impossible date-times instead of rolling them over", () => {
  assert.throws(() => toUnix("since", "2026-02-30T10:00:00Z", "start"), /not a real calendar date/);
  assert.throws(() => toUnix("since", "2026-06-15T24:00:00Z", "start"), /not a real date-time/);
  assert.throws(() => toUnix("since", "2026-06-15T10:60:00Z", "start"), /not a real date-time/);
  assert.throws(() => toUnix("since", "2026-06-15T10:00:61+02:00", "start"), /not a real date-time/);
  assert.equal(toUnix("since", "2026-06-15T23:59:59Z", "start"), Date.parse("2026-06-15T23:59:59Z") / 1000);
});
