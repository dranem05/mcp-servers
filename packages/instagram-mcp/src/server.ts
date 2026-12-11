import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { expiryStatus, TokenManager } from "./credentials.js";
import { chooseAccount, listAssignedAccounts } from "./accounts.js";
import { buildUrl, FetchLike, graphGet, graphGetPaged, InstagramApiError, Params, redact } from "./graph.js";
import { resolveWeeklyRange, toUnix, withinLagWindow } from "./dates.js";
import {
  ACCOUNT_METRICS,
  assertNoDeprecatedMetrics,
  DEFAULT_MEDIA_METRICS,
  FALLBACK_MEDIA_METRICS,
  MEDIA_METRICS,
  parseFollowsBreakdown,
  parseTotals,
  WEEKLY_SUM_METRICS,
} from "./insights.js";

export interface ServerContext {
  slug: string;
  tokenDir: string;
  tokenDirIsDefault?: boolean;
  apiVersion: string;
  fetch: FetchLike;
  now: () => Date;
}

const CAPTION_MAX = 200;
const MEDIA_FIELDS = ["id", "media_type", "media_product_type", "permalink", "timestamp"];

// Truncates by code points, so an emoji or other astral character is never
// split into half a surrogate pair.
function truncate(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length > max ? `${chars.slice(0, max).join("").trimEnd()}…` : text;
}

function pick(obj: any, keys: string[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of keys) if (obj?.[k] !== undefined && obj?.[k] !== null) out[k] = obj[k];
  return out;
}

export function createServer(ctx: ServerContext): McpServer {
  const server = new McpServer({ name: "instagram-mcp", version: "0.1.0" });
  const tokens = new TokenManager({
    slug: ctx.slug,
    tokenDir: ctx.tokenDir,
    tokenDirIsDefault: ctx.tokenDirIsDefault,
    now: ctx.now,
  });

  // Every tool result passes through here, so a token can never reach a
  // client even if some message upstream echoed one.
  function result(data: unknown): { content: Array<{ type: "text"; text: string }> } {
    const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
    return { content: [{ type: "text" as const, text: redact(text, tokens.knownSecrets()) }] };
  }

  // An error's message plus the save-token command that fits the current
  // credentials file. `onAccount` marks calls on the account id path.
  function explain(e: unknown, onAccount: boolean): string {
    let msg = e instanceof Error ? e.message : String(e);
    if (e instanceof InstagramApiError && e.code === 190) {
      msg += `\nThen run: ${tokens.renewCommand()}`;
    }
    const recorded = tokens.recordedUserId();
    if (e instanceof InstagramApiError && e.code === 100 && onAccount && recorded) {
      msg += `\nThe recorded account (id ${recorded}) may no longer be assigned to this token. If so, re-run save-token to pick an assigned account: ${tokens.renewCommand()}`;
    }
    return msg;
  }

  function errorResult(e: unknown, onAccount = false) {
    return { ...result({ error: explain(e, onAccount) }), isError: true };
  }

  function withWarnings(data: Record<string, unknown>, warnings: string[]) {
    return result(warnings.length ? { ...data, warnings } : data);
  }

  const url = (path: string, params?: Params) => buildUrl(ctx.apiVersion, path, params);

  // The professional account id for /{ig-user-id}/... paths: recorded in
  // the credentials file by save-token, else looked up from the accounts
  // assigned to the token (an error if there are several to choose from).
  async function userId(token: string, recorded?: string): Promise<string> {
    if (recorded) return recorded;
    const accounts = await listAssignedAccounts(ctx.fetch, ctx.apiVersion, token);
    const choose = `re-run save-token with --account <username-or-id> to record which one to use: ${tokens.renewCommand(" --account <username-or-id>")}`;
    return chooseAccount(accounts, undefined, choose).id;
  }

  server.tool(
    "instagram_account",
    "The Instagram professional account this token reads: user_id, username, followers_count, media_count, and when the stored access token expires (null when no expiry is known). Fields Meta does not return are left out.",
    {},
    async () => {
      try {
        const { creds, warnings } = tokens.get();
        const id = await userId(creds.access_token, creds.user_id);
        const account = await graphGet(
          ctx.fetch,
          url(id, { fields: "id,username,followers_count,media_count" }),
          creds.access_token
        );
        const expiry = expiryStatus(creds, ctx.now());
        return withWarnings(
          {
            user_id: account?.id !== undefined ? String(account.id) : id,
            ...pick(account, ["username", "followers_count", "media_count"]),
            tokenExpiresAt: creds.expires_at,
            ...("daysLeft" in expiry ? { tokenDaysRemaining: expiry.daysLeft } : {}),
          },
          warnings
        );
      } catch (e) {
        return errorResult(e, true);
      }
    }
  );

  server.tool(
    "instagram_recent_media",
    "Recent posts and reels on the account (newest first), from /{ig-user-id}/media. Stories are not included; use instagram_stories. " +
      "since/until filter by publish time and accept YYYY-MM-DD (whole UTC days, until inclusive), an ISO 8601 date-time with a timezone, or unix seconds. " +
      `Captions are truncated to ${CAPTION_MAX} characters.`,
    {
      since: z.string().optional().describe("Earliest publish time: YYYY-MM-DD, ISO 8601 with timezone, or unix seconds"),
      until: z.string().optional().describe("Latest publish time (a YYYY-MM-DD date is included whole)"),
      limit: z.number().int().min(1).max(100).optional().describe("Max items to return (default 10, max 100)"),
      include_caption: z.boolean().optional().describe("Include the caption (default true)"),
    },
    async ({ since, until, limit, include_caption }) => {
      try {
        const max = limit ?? 10;
        const withCaption = include_caption ?? true;
        const params: Params = {
          fields: [...MEDIA_FIELDS, ...(withCaption ? ["caption"] : [])].join(","),
          limit: max,
          since: since !== undefined ? toUnix("since", since, "start") : undefined,
          until: until !== undefined ? toUnix("until", until, "end") : undefined,
        };
        const { creds, warnings } = tokens.get();
        const id = await userId(creds.access_token, creds.user_id);
        const { items, truncated } = await graphGetPaged(ctx.fetch, url(`${id}/media`, params), creds.access_token, max);
        const media = items.map((m) => {
          const out = pick(m, MEDIA_FIELDS);
          if (withCaption && typeof m?.caption === "string") out.caption = truncate(m.caption, CAPTION_MAX);
          return out;
        });
        return withWarnings({ count: media.length, moreAvailable: truncated, media }, warnings);
      } catch (e) {
        return errorResult(e, true);
      }
    }
  );

  server.tool(
    "instagram_stories",
    "Stories currently live on the account (stories are only available for 24 hours), from /{ig-user-id}/stories. If the API rejects the call for this token type, the result carries Meta's error message.",
    {},
    async () => {
      try {
        const { creds, warnings } = tokens.get();
        const id = await userId(creds.access_token, creds.user_id);
        const { items } = await graphGetPaged(
          ctx.fetch,
          url(`${id}/stories`, { fields: MEDIA_FIELDS.join(",") }),
          creds.access_token,
          100
        );
        const stories = items.map((s) => pick(s, MEDIA_FIELDS));
        return withWarnings({ count: stories.length, stories }, warnings);
      } catch (e) {
        return errorResult(e, true);
      }
    }
  );

  server.tool(
    "instagram_media_insights",
    "Insights for one post, reel or story, from /{ig-media-id}/insights. " +
      `Known metrics: ${MEDIA_METRICS.join(", ")}; which apply depends on the media type (FEED, REELS, STORY). ` +
      "Checks first that the media belongs to the account this server reads. With no metrics given, requests a safe default set for the media type. An unsupported metric makes Meta reject the whole request.",
    {
      media_id: z.string().regex(/^\d+$/, "media_id must be a numeric Instagram media id").describe("Instagram media id"),
      metrics: z.array(z.string().min(1)).min(1).optional().describe("Metric names; omit for the default set"),
    },
    async ({ media_id, metrics }) => {
      try {
        if (metrics) assertNoDeprecatedMetrics(metrics);
        const { creds, warnings: tokenWarnings } = tokens.get();
        const warnings = [...tokenWarnings];
        const id = await userId(creds.access_token, creds.user_id);
        // A token can read every account assigned to it, so a media id from
        // another of those accounts would otherwise be answered silently.
        const media = await graphGet(
          ctx.fetch,
          url(media_id, { fields: "media_type,media_product_type,owner" }),
          creds.access_token
        );
        const ownerId = media?.owner?.id !== undefined && media?.owner?.id !== null ? String(media.owner.id) : undefined;
        if (ownerId !== undefined && ownerId !== id) {
          throw new Error(
            `Media ${media_id} belongs to Instagram account id ${ownerId}, not the account this server reads (id ${id}${creds.user_id && creds.username ? `, ${creds.username}` : ""}).`
          );
        }
        if (ownerId === undefined) {
          warnings.push(`Meta did not return the owner of media ${media_id}, so it could not be checked that the media belongs to account id ${id}.`);
        }
        const productType = typeof media?.media_product_type === "string" ? media.media_product_type : undefined;
        const chosen = metrics ?? ((productType && DEFAULT_MEDIA_METRICS[productType]) || FALLBACK_MEDIA_METRICS);
        const body = await graphGet(ctx.fetch, url(`${media_id}/insights`, { metric: chosen.join(",") }), creds.access_token);
        const { totals, noData } = parseTotals(body, chosen);
        return withWarnings(
          {
            media_id,
            ...(productType ? { media_product_type: productType } : {}),
            metrics: chosen,
            totals,
            ...(noData.length ? { noDataFor: noData } : {}),
            data: body?.data ?? [],
          },
          warnings
        );
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "instagram_account_insights",
    "Thin passthrough to /{ig-user-id}/insights. " +
      `Known metrics: ${ACCOUNT_METRICS.join(", ")} (impressions is deprecated and refused). ` +
      "Day metrics use period=day; with metric_type=total_value, total_value.value is the sum over since..until, except reach and accounts_engaged, which count unique accounts. " +
      "Demographics use period=lifetime with timeframe and breakdown. Meta defaults to the last 24 hours when since/until are omitted, can lag up to 48 hours, and leaves out metrics with no data instead of returning 0. " +
      "In time_series results, each end_time is the start of a Pacific-time day, not its end. " +
      "Returns Meta's data plus a totals map (null where no total was returned).",
    {
      metrics: z.array(z.string().min(1)).min(1).describe("Metric names"),
      period: z.string().optional().describe("day (default) or lifetime"),
      metric_type: z.enum(["total_value", "time_series"]).optional().describe("total_value or time_series"),
      since: z.string().optional().describe("YYYY-MM-DD (selects that calendar day onward), ISO 8601 with timezone, or unix seconds"),
      until: z.string().optional().describe("YYYY-MM-DD (that calendar day included), ISO 8601 with timezone, or unix seconds"),
      breakdown: z.string().optional().describe("e.g. follow_type, media_product_type, age, city, country, gender"),
      timeframe: z.string().optional().describe("For demographics, e.g. this_week or this_month"),
    },
    async ({ metrics, period, metric_type, since, until, breakdown, timeframe }) => {
      try {
        assertNoDeprecatedMetrics(metrics);
        const shown = {
          period: period ?? "day",
          metric_type,
          since: since !== undefined ? toUnix("since", since, "start") : undefined,
          until: until !== undefined ? toUnix("until", until, "end") : undefined,
          breakdown,
          timeframe,
        };
        const { creds, warnings } = tokens.get();
        const id = await userId(creds.access_token, creds.user_id);
        const body = await graphGet(
          ctx.fetch,
          url(`${id}/insights`, { metric: metrics.join(","), ...shown }),
          creds.access_token
        );
        const { totals, noData } = parseTotals(body, metrics);
        return withWarnings(
          {
            params: { metrics, ...shown },
            totals,
            ...(noData.length ? { noDataFor: noData } : {}),
            ...(breakdown === "follow_type" && metrics.includes("follows_and_unfollows")
              ? { follows: parseFollowsBreakdown(body) }
              : {}),
            // paging is left out: its links embed the access token and a
            // client can't use them.
            data: body?.data ?? [],
          },
          warnings
        );
      } catch (e) {
        return errorResult(e, true);
      }
    }
  );

  server.tool(
    "instagram_weekly_metrics",
    "Totals over a Monday-based range (default the whole week, or through yesterday if the week is not over): " +
      `${WEEKLY_SUM_METRICS.join(", ")}, plus follows, unfollows and net from follows_and_unfollows. ` +
      "Reach and accounts_engaged are deliberately not included: they count unique accounts per day, so summing days overcounts and a range total is not comparable week to week. " +
      "Days are Meta's Pacific-time calendar days, the same dates as given. Data can lag up to 48 hours; the result carries a note when the range ends that recently. " +
      "A null total means Meta returned no data for it (Meta omits a metric instead of returning 0, and omits follows under 100 followers).",
    {
      startMonday: z.string().describe("YYYY-MM-DD, must be a Monday"),
      endDate: z.string().optional().describe("YYYY-MM-DD (inclusive); defaults to that week's Sunday, or yesterday if sooner"),
    },
    async ({ startMonday, endDate }) => {
      try {
        const now = ctx.now();
        const range = resolveWeeklyRange(startMonday, endDate, now);
        const { creds, warnings } = tokens.get();
        const id = await userId(creds.access_token, creds.user_id);
        const common = { period: "day", metric_type: "total_value", since: range.since, until: range.until };

        const sums = await graphGet(
          ctx.fetch,
          url(`${id}/insights`, { metric: WEEKLY_SUM_METRICS.join(","), ...common }),
          creds.access_token
        );
        const { totals, noData } = parseTotals(sums, [...WEEKLY_SUM_METRICS]);

        // Separate request: a breakdown applies to every metric in a call,
        // and only follows_and_unfollows supports follow_type.
        // Its failure doesn't discard the sums above.
        const notes: string[] = [];
        let follows: ReturnType<typeof parseFollowsBreakdown> = null;
        let followsFailed = false;
        try {
          const followsBody = await graphGet(
            ctx.fetch,
            url(`${id}/insights`, { metric: "follows_and_unfollows", breakdown: "follow_type", ...common }),
            creds.access_token
          );
          follows = parseFollowsBreakdown(followsBody);
        } catch (e) {
          followsFailed = true;
          notes.push(`follows_and_unfollows request failed, so follows is null: ${explain(e, true)}`);
        }

        if (withinLagWindow(range.endDate, now)) {
          notes.push(`endDate ${range.endDate} is within 2 days of today; Meta data can lag up to 48 hours, so these totals may still grow.`);
        }
        if (range.days < 7) notes.push(`Range covers ${range.days} of 7 days.`);
        if (!follows && !followsFailed) notes.push("follows_and_unfollows returned no data (Meta omits it for accounts under 100 followers).");
        if (noData.length) notes.push(`No data returned for: ${noData.join(", ")} (usually means 0, or data not yet available).`);

        return withWarnings(
          {
            startMonday: range.startMonday,
            endDate: range.endDate,
            days: range.days,
            range: {
              since: range.since,
              until: range.until,
              sinceIso: new Date(range.since * 1000).toISOString(),
              untilIso: new Date(range.until * 1000).toISOString(),
            },
            totals,
            follows,
            ...(notes.length ? { notes } : {}),
          },
          warnings
        );
      } catch (e) {
        return errorResult(e, true);
      }
    }
  );

  return server;
}
