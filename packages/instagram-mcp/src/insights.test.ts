import { test } from "node:test";
import assert from "node:assert/strict";
import { assertNoDeprecatedMetrics, parseFollowsBreakdown, parseTotals } from "./insights.js";

// Synthetic responses shaped like /{ig-user-id}/insights with
// metric_type=total_value.
const followsResponse = {
  data: [
    {
      name: "follows_and_unfollows",
      period: "day",
      title: "Follows and unfollows",
      total_value: {
        breakdowns: [
          {
            dimension_keys: ["follow_type"],
            results: [
              { dimension_values: ["FOLLOWER"], value: 12 },
              { dimension_values: ["NON_FOLLOWER"], value: 5 },
              { dimension_values: ["UNKNOWN"], value: 1 },
            ],
          },
        ],
      },
      id: "17841400000000001/insights/follows_and_unfollows/day",
    },
  ],
};

test("follows_and_unfollows breakdown splits into follows, unfollows and net", () => {
  assert.deepEqual(parseFollowsBreakdown(followsResponse), { follows: 12, unfollows: 5, net: 7, other: { UNKNOWN: 1 } });
});

test("follows split is null when Meta omits the metric or its breakdown", () => {
  assert.equal(parseFollowsBreakdown({ data: [] }), null);
  assert.equal(parseFollowsBreakdown({ data: [{ name: "follows_and_unfollows", total_value: { value: 3 } }] }), null);
  assert.equal(parseFollowsBreakdown({}), null);
});

test("follows split with a single zero FOLLOWER result is all zeros, not null", () => {
  const zero = {
    data: [
      {
        name: "follows_and_unfollows",
        total_value: { breakdowns: [{ dimension_keys: ["follow_type"], results: [{ dimension_values: ["FOLLOWER"], value: 0 }] }] },
      },
    ],
  };
  assert.deepEqual(parseFollowsBreakdown(zero), { follows: 0, unfollows: 0, net: 0 });
});

test("parseTotals reads total_value, single lifetime values, and marks missing metrics", () => {
  const body = {
    data: [
      { name: "views", total_value: { value: 1200 } },
      { name: "likes", values: [{ value: 40 }] },
      { name: "reach", values: [{ value: 10, end_time: "a" }, { value: 12, end_time: "b" }] },
    ],
  };
  const { totals, noData } = parseTotals(body, ["views", "likes", "reach", "shares"]);
  assert.deepEqual(totals, { views: 1200, likes: 40, reach: null, shares: null });
  assert.deepEqual(noData, ["reach", "shares"]);
});

test("impressions is refused as deprecated", () => {
  assert.throws(() => assertNoDeprecatedMetrics(["views", "impressions"]), /deprecated/);
  assert.doesNotThrow(() => assertNoDeprecatedMetrics(["views", "reach"]));
});
