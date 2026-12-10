// Parsing of /insights responses. Meta returns
//   {"data": [{"name", "period", "title", "description",
//              "total_value": {"value", "breakdowns": [...]}?,
//              "values": [{"value", "end_time"?}]?}]}
// and leaves a metric out entirely when it has no data, rather than
// returning 0.

export const ACCOUNT_METRICS = [
  "accounts_engaged",
  "comments",
  "follows_and_unfollows",
  "likes",
  "profile_links_taps",
  "reach",
  "replies",
  "reposts",
  "saves",
  "shares",
  "total_interactions",
  "views",
  "follower_demographics",
  "engaged_audience_demographics",
] as const;

export const MEDIA_METRICS = [
  "views",
  "reach",
  "likes",
  "comments",
  "shares",
  "saved",
  "total_interactions",
  "follows",
  "profile_visits",
  "profile_activity",
  "reposts",
  "navigation",
  "replies",
  "link_clicks",
  "ig_reels_avg_watch_time",
  "reels_skip_rate",
] as const;

// Default media metrics when the caller names none. FEED and REELS share
// the documented common set; stories have no likes, comments or saves.
export const DEFAULT_MEDIA_METRICS: Record<string, string[]> = {
  FEED: ["views", "reach", "likes", "comments", "shares", "saved", "total_interactions"],
  REELS: ["views", "reach", "likes", "comments", "shares", "saved", "total_interactions"],
  STORY: ["views", "reach", "replies", "shares", "total_interactions"],
};
export const FALLBACK_MEDIA_METRICS = ["views", "reach", "likes", "comments", "shares", "saved", "total_interactions"];

// Weekly totals: only metrics whose total_value over a range is a plain sum
// of daily activity. reach and accounts_engaged count unique accounts, so a
// range total is not a sum of days and they are left out.
export const WEEKLY_SUM_METRICS = ["views", "total_interactions", "likes", "comments", "shares", "saves"] as const;

export function assertNoDeprecatedMetrics(metrics: string[]): void {
  if (metrics.includes("impressions")) {
    throw new Error("The impressions metric is deprecated by Meta and is not offered; use views instead.");
  }
}

export interface MetricEntry {
  name?: string;
  period?: string;
  total_value?: { value?: unknown; breakdowns?: unknown };
  values?: Array<{ value?: unknown; end_time?: string }>;
}

// The metric's total if the response carries one: total_value.value, or the
// single value of a lifetime metric. Null for a time series or no number.
export function metricTotal(entry: MetricEntry): number | null {
  const tv = entry.total_value?.value;
  if (typeof tv === "number") return tv;
  if (Array.isArray(entry.values) && entry.values.length === 1 && typeof entry.values[0]?.value === "number") {
    return entry.values[0].value as number;
  }
  return null;
}

export function parseTotals(body: any, requested: string[]): { totals: Record<string, number | null>; noData: string[] } {
  const entries: MetricEntry[] = Array.isArray(body?.data) ? body.data : [];
  const totals: Record<string, number | null> = {};
  for (const name of requested) totals[name] = null;
  for (const e of entries) {
    if (typeof e?.name === "string") totals[e.name] = metricTotal(e);
  }
  const noData = requested.filter((m) => totals[m] === null);
  return { totals, noData };
}

export interface FollowSplit {
  follows: number;
  unfollows: number;
  net: number;
  other?: Record<string, number>;
}

// follows_and_unfollows with breakdown=follow_type: the FOLLOWER result is
// new follows and NON_FOLLOWER is unfollows. Any other dimension value
// (e.g. UNKNOWN) is reported under `other` and not counted. Null when the
// metric or its breakdown is absent (Meta omits it under 100 followers).
export function parseFollowsBreakdown(body: any): FollowSplit | null {
  const entries: any[] = Array.isArray(body?.data) ? body.data : [];
  const entry = entries.find((e) => e?.name === "follows_and_unfollows");
  const breakdowns: any[] = Array.isArray(entry?.total_value?.breakdowns) ? entry.total_value.breakdowns : [];
  const bd = breakdowns.find((b) => Array.isArray(b?.dimension_keys) && b.dimension_keys.includes("follow_type")) ?? breakdowns[0];
  const results: any[] = Array.isArray(bd?.results) ? bd.results : [];
  if (!entry || results.length === 0) return null;
  const keyIndex = Array.isArray(bd.dimension_keys) ? Math.max(0, bd.dimension_keys.indexOf("follow_type")) : 0;
  let follows = 0;
  let unfollows = 0;
  const other: Record<string, number> = {};
  for (const r of results) {
    const key = String(r?.dimension_values?.[keyIndex] ?? "");
    const value = typeof r?.value === "number" ? r.value : 0;
    if (key === "FOLLOWER") follows += value;
    else if (key === "NON_FOLLOWER") unfollows += value;
    else other[key || "(none)"] = (other[key || "(none)"] ?? 0) + value;
  }
  return { follows, unfollows, net: follows - unfollows, ...(Object.keys(other).length ? { other } : {}) };
}
