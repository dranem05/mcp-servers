import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { expiryStatus, TokenManager } from "./credentials.js";
import { chooseAccount, listAssignedAccounts } from "./accounts.js";
import {
  buildUrl,
  FetchLike,
  graphGet,
  graphGetPaged,
  graphPost,
  graphPostComment,
  InstagramApiError,
  Params,
  redact,
  REQUEST_TIMEOUT_MS,
  RequestCanceledError,
  RequestTimedOutError,
  RUPLOAD_HOST,
  ruploadPost,
  ruploadUrl,
} from "./graph.js";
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
import {
  ACCOUNT_LOOKUP_TIMEOUT_MS,
  ALT_TEXT_MAX,
  CAPTION_MAX as PUBLISH_CAPTION_MAX,
  CREATE_TIMEOUT_MS,
  DETAILS_TIMEOUT_MS,
  HASHTAG_MAX,
  MENTION_MAX,
  MIN_REQUEST_MS,
  POLL_INTERVAL_MS,
  PUBLISH_BUDGET_MS,
  PUBLISH_POST_TIMEOUT_MS,
  PUBLISH_RESERVE_MS,
  PublishBudget,
  STATUS_TIMEOUT_MS,
  assertEncodable,
  NOTHING_SENT,
  textLength,
  validateAltText,
  validateCaption,
  validateImageUrl,
  validatePublicUrl,
} from "./publish.js";
import {
  BlockedError,
  CallBudget,
  CLOCK_SLACK_MS,
  COMMENT_MAX,
  definitelyRefused,
  matchPublishedReel,
  neededMbitPerS,
  publishBlocked,
  publishSummary,
  readVideo,
  ReadTimedOutError,
  readWithin,
  RECORD_RETAIN_DAYS,
  ReelRecord,
  ReelRecords,
  reelRecordDir,
  ReelView,
  THUMB_OFFSET_MAX_MS,
  UPLOAD_MAX_MS,
  UPLOAD_TAIL_MS,
  UploadState,
  validateVideoPath,
  VideoBytes,
} from "./reels.js";

export interface ServerContext {
  slug: string;
  tokenDir: string;
  tokenDirIsDefault?: boolean;
  apiVersion: string;
  fetch: FetchLike;
  now: () => Date;
  // Waiting between container status checks; tests inject instant versions.
  sleep?: (ms: number) => Promise<void>;
  // Milliseconds from a monotonic clock, for the status-check deadline.
  clock?: () => number;
  // Reads a Reel's video file; tests inject a slow or canceled read.
  readVideo?: (path: string, signal: AbortSignal) => Promise<VideoBytes>;
}

const CAPTION_MAX = 200;
const PUBLISHED_FIELDS = ["id", "permalink", "media_type", "timestamp"];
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

// Meta returns at most 50 comments per page.
const COMMENTS_PAGE = 50;
const COMMENTS_MAX = 500;
const COMMENT_FIELDS = ["id", "text", "timestamp", "username", "from{id,username}", "like_count", "hidden", "parent_id"];

// One comment as a tool returns it. `username` falls back to from.username;
// `from_id` is Meta's id for the commenter on this account.
function commentOut(c: any): Record<string, unknown> {
  const out = pick(c, ["id", "text", "timestamp", "username", "like_count", "hidden", "parent_id"]);
  if (out.username === undefined && typeof c?.from?.username === "string") out.username = c.from.username;
  if (c?.from?.id !== undefined && c?.from?.id !== null) out.from_id = String(c.from.id);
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
  // `pageTimeout` bounds each lookup request, for callers with a deadline.
  async function userId(token: string, recorded?: string, pageTimeout?: () => number): Promise<string> {
    if (recorded) return recorded;
    const accounts = await listAssignedAccounts(ctx.fetch, ctx.apiVersion, token, pageTimeout);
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
    "instagram_media_comments",
    "Comments on one of the account's posts or Reels, newest first, from /{ig-media-id}/comments: id, text, timestamp, username, like_count, hidden, and each comment's replies. " +
      "Checks first that the media belongs to the account this server reads. Text is returned whole. " +
      `The call takes at most about ${PUBLISH_BUDGET_MS / 1000} s; a limit that needs more pages than fit in that time is an error asking for a smaller one. Needs instagram_manage_comments.`,
    {
      media_id: z.string().regex(/^\d+$/, "media_id must be a numeric Instagram media id").describe("Instagram media id"),
      limit: z.number().int().min(1).max(COMMENTS_MAX).optional().describe(`Max top-level comments to return (default ${COMMENTS_PAGE}, max ${COMMENTS_MAX})`),
      include_replies: z.boolean().optional().describe("Include each comment's replies (default true)"),
    },
    async ({ media_id, limit, include_replies }, extra) => {
      const budget = new CallBudget(clock);
      const signal = extra.signal;
      // Each request gets at most 30 s, cut to the call's time left; a cancel
      // or no time left stops before the next request.
      const nextTimeout = () => {
        if (signal.aborted) throw new Error("The call was canceled.");
        const t = budget.requestTimeout(REQUEST_TIMEOUT_MS);
        if (t === undefined) throw new Error(`This call's time ran out before all the comments asked for were read. Ask for a smaller limit.`);
        return t;
      };
      try {
        const { creds, warnings: tokenWarnings } = tokens.get();
        const warnings = [...tokenWarnings];
        const id = await userId(creds.access_token, creds.user_id, nextTimeout);
        const media = await graphGet(ctx.fetch, url(media_id, { fields: "owner" }), creds.access_token, nextTimeout(), "read_comments");
        const ownerId = media?.owner?.id !== undefined && media?.owner?.id !== null ? String(media.owner.id) : undefined;
        if (ownerId !== undefined && ownerId !== id) {
          throw new Error(`Media ${media_id} belongs to Instagram account id ${ownerId}, not the account this server reads (id ${id}).`);
        }
        if (ownerId === undefined) {
          warnings.push(`Meta did not return the owner of media ${media_id}, so it could not be checked that the media belongs to account id ${id}.`);
        }
        const max = limit ?? COMMENTS_PAGE;
        const withReplies = include_replies ?? true;
        const fields = [...COMMENT_FIELDS, ...(withReplies ? [`replies{${COMMENT_FIELDS.join(",")}}`] : [])].join(",");
        const { items, truncated } = await graphGetPaged(
          ctx.fetch,
          url(`${media_id}/comments`, { fields, limit: Math.min(max, COMMENTS_PAGE) }),
          creds.access_token,
          max,
          20,
          nextTimeout,
          "read_comments"
        );
        const comments = items.map((c) => {
          const out = commentOut(c);
          if (withReplies) {
            const replies = Array.isArray(c?.replies?.data) ? c.replies.data : [];
            out.replies = replies.map(commentOut);
            if (typeof c?.replies?.paging?.next === "string") out.moreRepliesAvailable = true;
          }
          return out;
        });
        return withWarnings({ media_id, count: comments.length, moreAvailable: truncated, comments }, warnings);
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

  // Publishing. A call creates one container, waits for it to be FINISHED,
  // and sends media_publish at most once; nothing here retries a POST, and
  // a failed or unknown publish outcome is reported rather than repeated.
  // Each call runs within a PublishBudget (see publish.ts), and stops short
  // of media_publish if the budget runs out or the client cancels the call.
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const clock = ctx.clock ?? (() => performance.now());

  // One publish at a time per server, so a client that gives up on a slow
  // call and calls again can't start a second post while the first is
  // still in flight.
  let publishInFlight = false;

  type PublishKind = "image" | "story" | "reel";
  const CHECK_RECENT: Record<PublishKind, string> = {
    image: "Check instagram_recent_media",
    story: "Check instagram_stories",
    reel: "Check instagram_reel_status or instagram_recent_media",
  };

  // The params graphPost would send: it drops undefined and empty values.
  const sentParams = (params: Params): Params =>
    Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined && v !== ""));

  // Meta returns ids as strings. A JSON number this long has already lost
  // precision in parsing, so it could name the wrong object; it is treated
  // as no id.
  const idOf = (body: any): string | undefined => (typeof body?.id === "string" ? body.id : undefined);

  const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

  // A new message for an error from a request. A Meta error keeps its type
  // and code, so explain() still adds the save-token command for an expired
  // or invalid token.
  function withMessage(e: unknown, message: string): Error {
    return e instanceof InstagramApiError ? new InstagramApiError(message, e.status, e.code, e.subcode) : new Error(message);
  }

  function publishOutcomeUnknown(kind: PublishKind, containerId: string, detail: string, cause?: unknown): Error {
    return withMessage(
      cause,
      `Publish outcome unknown: the media_publish request for container ${containerId} ${detail}. ` +
        (kind === "reel"
          ? `The Reel may or may not have gone out, and this server will never publish container ${containerId} again. ${UNKNOWN_NEXT}`
          : `The post may or may not have gone out. ${CHECK_RECENT[kind]} before trying again; this server never retries publishing.`)
    );
  }

  // Ends the call before media_publish when the client has canceled it (or
  // its connection closed). `stage` says how far the call got.
  function stopIfCanceled(signal: AbortSignal, stage: { containerId: string; lastStatus: string } | string): void {
    if (!signal.aborted) return;
    if (typeof stage === "string") {
      throw new Error(`The call was canceled ${stage}, so nothing was published.`);
    }
    throw new Error(
      `The call was canceled, so container ${stage.containerId} was not published (last status ${stage.lastStatus}). Nothing more was sent.`
    );
  }

  const CONTAINER_STATUSES = new Set(["FINISHED", "IN_PROGRESS", "ERROR", "EXPIRED", "PUBLISHED"]);

  function outOfTime(containerId: string, lastStatus: string): Error {
    return new Error(
      `Container ${containerId} was not published: this call's time for getting it ready ran out (last status ${lastStatus}). ` +
        "Nothing was posted; a new call creates a new container."
    );
  }

  // Polls the container until FINISHED. Throws, naming the container and its
  // last status, on any other outcome, when the budget leaves no time for
  // another check, or when the call is canceled; returns only on FINISHED.
  async function waitForFinished(containerId: string, token: string, budget: PublishBudget, signal: AbortSignal): Promise<void> {
    let last = "not yet checked";
    for (;;) {
      stopIfCanceled(signal, { containerId, lastStatus: last });
      const timeout = budget.requestTimeout(STATUS_TIMEOUT_MS);
      if (timeout === undefined) throw outOfTime(containerId, last);
      let body: any;
      try {
        body = await graphGet(ctx.fetch, url(containerId, { fields: "status_code" }), token, timeout, "publish");
      } catch (e) {
        throw withMessage(e, `Could not read the status of container ${containerId}, so it was not published: ${messageOf(e)}`);
      }
      const status = typeof body?.status_code === "string" ? body.status_code : undefined;
      // Meta's own status names are shown as is; anything else is quoted and
      // cut short, since it is unchecked text from the response.
      last = status === undefined ? "none" : CONTAINER_STATUSES.has(status) ? status : JSON.stringify(status).slice(0, 80);
      stopIfCanceled(signal, { containerId, lastStatus: last });
      switch (status) {
        case "FINISHED":
          return;
        case "IN_PROGRESS":
          if (!budget.canWait(POLL_INTERVAL_MS)) {
            throw new Error(
              `Container ${containerId} was still IN_PROGRESS when this call's time for processing ran out (last status IN_PROGRESS), so it was not published. Nothing was posted; a new call creates a new container.`
            );
          }
          await sleep(POLL_INTERVAL_MS);
          continue;
        case "ERROR":
          throw new Error(
            `Container ${containerId} failed processing (last status ERROR), so it was not published. Common causes: the image is not a JPEG, is not publicly reachable, or is outside the size or aspect-ratio limits.`
          );
        case "EXPIRED":
          throw new Error(`Container ${containerId} expired (last status EXPIRED), so it was not published.`);
        case "PUBLISHED":
          throw new Error(
            `Container ${containerId} reported PUBLISHED before this call published it (last status PUBLISHED). Nothing more was sent. Check recent media to see what is live.`
          );
        default:
          throw new Error(`Container ${containerId} returned an unrecognized status (last status ${last}), so it was not published.`);
      }
    }
  }

  // The result once media_publish has returned a media id: the post is
  // live from here on, so nothing in it may report an error.
  async function publishedResult(mediaId: string, containerId: string, token: string, budget: PublishBudget): Promise<Record<string, unknown>> {
    const out: Record<string, unknown> = { published: true, media_id: mediaId, container_id: containerId };
    if (!/^\d+$/.test(mediaId)) {
      out.note = "Published. Meta returned a non-numeric media id, so its details were not read. Do not publish again.";
      return out;
    }
    // A whole millisecond, as AbortSignal.timeout requires.
    const detailsTimeout = Math.floor(Math.min(DETAILS_TIMEOUT_MS, budget.remaining()));
    if (detailsTimeout < MIN_REQUEST_MS) {
      out.note = "Published. Its details were not read because this call's time ran out. Do not publish again.";
      return out;
    }
    try {
      const details = await graphGet(ctx.fetch, url(mediaId, { fields: PUBLISHED_FIELDS.join(",") }), token, detailsTimeout, "publish");
      Object.assign(out, pick(details, PUBLISHED_FIELDS.filter((f) => f !== "id")));
    } catch (e) {
      out.note = `Published, but its details could not be read: ${messageOf(e)}. Do not publish again.`;
    }
    return out;
  }

  async function publish(kind: PublishKind, containerParams: Params, dryRun: boolean, budget: PublishBudget, signal: AbortSignal) {
    const { creds, warnings } = tokens.get();
    const token = creds.access_token;
    const v = ctx.apiVersion;

    if (dryRun) {
      const accountId = creds.user_id ?? "{ig-user-id: looked up from the token when publishing}";
      return withWarnings(
        {
          dry_run: true,
          nothing_sent: true,
          requests: [
            { step: "create container", method: "POST", path: `/${v}/${accountId}/media`, params: sentParams(containerParams) },
            {
              step: `wait until the container is FINISHED (checked every ${POLL_INTERVAL_MS / 1000}s while the call's time allows)`,
              method: "GET",
              path: `/${v}/{container-id}`,
              params: { fields: "status_code" },
            },
            { step: "publish (once, never retried)", method: "POST", path: `/${v}/${accountId}/media_publish`, params: { creation_id: "{container-id}" } },
            { step: "read the published post", method: "GET", path: `/${v}/{media-id}`, params: { fields: PUBLISHED_FIELDS.join(",") } },
          ],
        },
        warnings
      );
    }

    if (publishInFlight) {
      throw new Error("Another publish call is still running on this server. Wait for its result, then check recent media before publishing again.");
    }
    publishInFlight = true;
    try {
      stopIfCanceled(signal, "before anything was sent");
      const id = await userId(token, creds.user_id, () => {
        const t = budget.requestTimeout(ACCOUNT_LOOKUP_TIMEOUT_MS);
        if (t === undefined) throw new Error("This call's time ran out while looking up the account, before a container was created, so nothing was published.");
        return t;
      });
      stopIfCanceled(signal, "before the media container was created");

      const createTimeout = budget.requestTimeout(CREATE_TIMEOUT_MS);
      if (createTimeout === undefined) {
        throw new Error("This call's time ran out before the media container was created, so nothing was published.");
      }
      let created: any;
      try {
        created = await graphPost(ctx.fetch, url(`${id}/media`), containerParams, token, createTimeout);
      } catch (e) {
        throw withMessage(e, `Creating the media container failed, so nothing was published: ${messageOf(e)}`);
      }
      const containerId = idOf(created);
      if (containerId === undefined || !/^\d+$/.test(containerId)) {
        throw new Error("Meta's response to creating the container had no numeric container id, so nothing was published.");
      }

      await waitForFinished(containerId, token, budget, signal);

      // The last checks before the one media_publish request. From here on
      // a cancel changes nothing: the request runs to its own result.
      stopIfCanceled(signal, { containerId, lastStatus: "FINISHED" });
      if (!budget.canPublish()) throw outOfTime(containerId, "FINISHED");

      // The single media_publish request. Any failure here, including a
      // 4xx, is reported as an unknown outcome rather than retried.
      let published: any;
      try {
        published = await graphPost(ctx.fetch, url(`${id}/media_publish`), { creation_id: containerId }, token, PUBLISH_POST_TIMEOUT_MS);
      } catch (e) {
        throw publishOutcomeUnknown(kind, containerId, `failed: ${messageOf(e)}`, e);
      }
      const mediaId = idOf(published);
      if (mediaId === undefined) {
        throw publishOutcomeUnknown(kind, containerId, "returned no media id");
      }

      return withWarnings(await publishedResult(mediaId, containerId, token, budget), warnings);
    } finally {
      publishInFlight = false;
    }
  }

  // The publish tools refuse any argument they do not define, so a
  // misspelled one (captions, alt) is never dropped while the post goes out.
  // The SDK validates arguments against this schema before the handler
  // runs; a plain shape of fields would instead strip unknown keys.
  function strictArgs<T extends z.ZodRawShape>(shape: T) {
    const accepted = Object.keys(shape).join(", ");
    return z.strictObject(shape, {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `Unknown argument(s): ${issue.keys.join(", ")}. This tool accepts only: ${accepted}. Nothing was sent.`
          : undefined,
    });
  }

  const PUBLIC_WARNING =
    "Posts publicly to the account, and cannot be undone through this server (it has no delete tool). " +
    "It creates one media container, waits until Meta reports it FINISHED (checked every 2 s), then sends one publish request; it never retries publishing. " +
    `The whole call takes at most about ${PUBLISH_BUDGET_MS / 1000} s: the publish request is sent only if the container is FINISHED within ${(PUBLISH_BUDGET_MS - PUBLISH_RESERVE_MS) / 1000} s of the call starting, otherwise nothing is published and the error names the container and its last status. ` +
    "If the call is canceled (or the client times out) before the publish request is sent, nothing more is sent and nothing is published. Once it has been sent, a cancel does not stop it, and the post may go out without the result reaching the client: check recent media before calling again. " +
    "If the result says the outcome is unknown, the post may be live: check recent media before calling again. " +
    "Meta fetches image_url itself, so it must be a publicly reachable https URL to a JPEG (PNG is rejected), at most 8 MB, with no whitespace, control or invisible characters and no user name or password in it. " +
    "Meta allows 100 published posts per rolling 24 hours (see instagram_publishing_limit). Needs the instagram_content_publish permission. " +
    "Arguments other than those listed are refused before anything is sent. " +
    "dry_run: true checks the inputs and returns the requests that would be sent, without sending any.";

  server.registerTool(
    "instagram_publish_image",
    {
      description:
        `Publish one image to the feed. ${PUBLIC_WARNING} ` +
        "Feed images: aspect ratio 4:5 to 1.91:1, width 320 to 1440 px. " +
        `caption: at most ${PUBLISH_CAPTION_MAX} characters (UTF-16 code units, so an emoji counts as 2), ${HASHTAG_MAX} hashtags and ${MENTION_MAX} @-mentions. ` +
        `alt_text: at most ${ALT_TEXT_MAX} characters.`,
      inputSchema: strictArgs({
        image_url: z.string().describe("Public https URL of a JPEG image"),
        caption: z.string().optional().describe(`Caption, at most ${PUBLISH_CAPTION_MAX} characters, ${HASHTAG_MAX} hashtags, ${MENTION_MAX} @-mentions`),
        alt_text: z.string().optional().describe(`Alt text for the image, at most ${ALT_TEXT_MAX} characters`),
        dry_run: z.boolean().optional().describe("Check inputs and show the requests without sending any (default false)"),
      }),
    },
    async ({ image_url, caption, alt_text, dry_run }, extra) => {
      const budget = new PublishBudget(clock);
      try {
        validateImageUrl(image_url);
        if (caption !== undefined) validateCaption(caption);
        if (alt_text !== undefined) validateAltText(alt_text);
        return await publish("image", { image_url, caption, alt_text }, dry_run === true, budget, extra.signal);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "instagram_publish_story",
    {
      description:
        `Publish one image as a Story. ${PUBLIC_WARNING} ` +
        "Stories take no caption or alt text (passing either is refused); 9:16 is recommended. Link, poll and location stickers cannot be added to a Story through the API.",
      inputSchema: strictArgs({
        image_url: z.string().describe("Public https URL of a JPEG image"),
        dry_run: z.boolean().optional().describe("Check inputs and show the requests without sending any (default false)"),
      }),
    },
    async ({ image_url, dry_run }, extra) => {
      const budget = new PublishBudget(clock);
      try {
        validateImageUrl(image_url);
        return await publish("story", { image_url, media_type: "STORIES" }, dry_run === true, budget, extra.signal);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "instagram_publishing_limit",
    "Read-only. How many posts the account has published in the current rolling 24-hour window (quota_usage) and the limit that applies (config: quota_total, quota_duration in seconds), from /{ig-user-id}/content_publishing_limit.",
    {},
    async () => {
      try {
        const { creds, warnings } = tokens.get();
        const id = await userId(creds.access_token, creds.user_id);
        const body = await graphGet(
          ctx.fetch,
          url(`${id}/content_publishing_limit`, { fields: "quota_usage,config" }),
          creds.access_token,
          undefined,
          "publish"
        );
        const first = Array.isArray(body?.data) ? body.data[0] : undefined;
        const limit = pick(first, ["quota_usage", "config"]);
        return withWarnings(Object.keys(limit).length ? limit : { note: "Meta returned no publishing limit data." }, warnings);
      } catch (e) {
        return errorResult(e, true);
      }
    }
  );

  // Reels. Meta processes a video for up to several minutes, longer than
  // one call may last, so a Reel takes several calls:
  // instagram_reel_create makes the container (and sends a local file's
  // bytes to rupload.facebook.com), instagram_reel_upload continues an
  // upload that did not finish, instagram_reel_status says where a
  // container stands, and instagram_publish_reel publishes a FINISHED one,
  // once. Each call ends within PUBLISH_BUDGET_MS of starting. Every
  // container created is recorded (ReelRecords) before anything more is sent
  // for it, so after a timeout or cancel the status tool can name it.
  const reels = new ReelRecords(reelRecordDir(ctx.tokenDir, ctx.slug), ctx.now);
  const readVideoFile = ctx.readVideo ?? readVideo;
  let commentInFlight = false;

  // One Reel upload at a time per server: an upload holds the whole file in
  // memory, so this bounds memory to one file. The slot names its container
  // once that exists, so publishing can refuse the container meanwhile.
  let uploadSlot: { containerId?: string } | undefined;
  function takeUploadSlot(outcome: string): { containerId?: string } {
    if (uploadSlot) {
      throw new Error(
        `Another Reel upload${uploadSlot.containerId ? ` (container ${uploadSlot.containerId})` : ""} is still running on this server; only one runs at a time. Wait for its result. ${outcome}`
      );
    }
    uploadSlot = {};
    return uploadSlot;
  }
  function releaseUploadSlot(slot: { containerId?: string } | undefined): void {
    if (slot && uploadSlot === slot) uploadSlot = undefined;
  }

  // What a local file needs to be uploaded: one call's upload time.
  const uploadLimit = (bytes: number) =>
    `This file is ${bytes} bytes to send and must be sent within one call, which gives the upload at most about ${UPLOAD_MAX_MS / 1000} s: ` +
    `it needs an upload speed of about ${neededMbitPerS(bytes, UPLOAD_MAX_MS)} Mbit/s or more. Over a slower link, host the file and create the Reel with video_url.`;
  const CONTAINER_TTL_MS = 24 * 60 * 60 * 1000;

  // The account id, looked up within the call's budget when the credentials
  // file does not record it.
  function lookupTimeout(budget: { requestTimeout(capMs: number): number | undefined }) {
    return () => {
      const t = budget.requestTimeout(ACCOUNT_LOOKUP_TIMEOUT_MS);
      if (t === undefined) throw new Error("This call's time ran out while looking up the account, before anything was created or published.");
      return t;
    };
  }

  // Throws, saying which, unless `rec` is a record of a container this
  // server created on account `accountId`. `outcome` ends the message.
  function assertOwnRecord(containerId: string, rec: ReelView | undefined, accountId: string | undefined, outcome: string): ReelView {
    if (!rec) {
      throw new Error(
        `Container ${containerId} has no record on this server: it was not created here with instagram_reel_create (or its record is over ${RECORD_RETAIN_DAYS} days old), so it cannot be confirmed to belong to this account. ${outcome}`
      );
    }
    if (accountId !== undefined && rec.account_id !== accountId) {
      throw new Error(
        `Container ${containerId} belongs to another account: it was created on Instagram account id ${rec.account_id}, not the account this server now uses (id ${accountId}). ${outcome}`
      );
    }
    return rec;
  }

  // Throws if a publish request may already have published this container:
  // it was published, or an earlier request's outcome is not known to be
  // "nothing published".
  function assertNotSentForPublish(containerId: string, p: ReelView["publish"], outcome: string): void {
    if (!publishBlocked(p)) return;
    throw blockedError(containerId, p, outcome);
  }

  const LIVE_CHECK_TIMEOUT_MS = 10_000;
  const LIVE_CHECK_LIMIT = 50;
  const UNKNOWN_NEXT =
    "Check instagram_reel_status with this container_id: it records a PUBLISHED status, and looks for the Reel among the account's recent media by its caption. " +
    "If it stays not live, post it again by creating a new Reel; never republish this container.";

  function blockedError(containerId: string, p: ReelView["publish"], outcome: string): Error {
    if (p.published) {
      return new Error(`Container ${containerId} was already published${p.published.media_id ? ` as media ${p.published.media_id}` : ""}. ${outcome}`);
    }
    return new Error(
      `A publish request for container ${containerId} was already sent (at ${p.attempt?.sent_at}) and its outcome is unknown, so it may already be published. ` +
        `This server never sends another publish request for a container unless Meta refused the earlier one. ${UNKNOWN_NEXT} ${outcome}`
    );
  }

  // Meta's text, redacted before it is cut, so a cut through a token can't
  // leave part of it behind.
  const redactedCut = (text: string, max: number) => redact(text, tokens.knownSecrets()).slice(0, max);

  // Meta's status_code for a container, shown as is when it is one of
  // Meta's names, otherwise quoted and cut short.
  async function containerStatus(containerId: string, token: string, timeoutMs: number): Promise<{ code?: string; shown: string; status?: string }> {
    const body = await graphGet(ctx.fetch, url(containerId, { fields: "status_code,status" }), token, timeoutMs, "publish");
    const code = typeof body?.status_code === "string" ? body.status_code : undefined;
    const shown = code === undefined ? "none" : CONTAINER_STATUSES.has(code) ? code : redactedCut(JSON.stringify(code), 80);
    const status = typeof body?.status === "string" ? redactedCut(body.status, 300) : undefined;
    return { code, shown, status };
  }

  function statusMeaning(code: string | undefined, rec: ReelView | undefined): string {
    switch (code) {
      case "IN_PROGRESS":
        if (rec?.source === "file" && rec.upload !== "complete") {
          return "The upload from this server did not finish (or its reply was lost), so Meta may not have the whole video. Continue with instagram_reel_upload; if Meta already has it, the status turns FINISHED.";
        }
        return "Meta is still processing the video. Check again in about a minute (Meta suggests once a minute, for up to 5 minutes).";
      case "FINISHED":
        if (rec?.publish.published) {
          return `This server has recorded it as published${rec.publish.published.media_id ? ` as media ${rec.publish.published.media_id}` : ""}; Meta's status has not caught up yet. It cannot be published again.`;
        }
        return rec && publishBlocked(rec.publish)
          ? `Ready, but a publish request was already sent for it and its outcome is unknown, so this server will not publish it. ${UNKNOWN_NEXT}`
          : "Ready to publish with instagram_publish_reel.";
      case "PUBLISHED":
        return `Published${rec?.publish.published?.media_id ? ` as media ${rec.publish.published.media_id}` : ""}. It cannot be published again.`;
      case "ERROR":
        return "Meta could not process the video (status holds Meta's error detail). It cannot be published; create a new Reel. Common causes: the format, size, duration, frame rate or aspect ratio is outside Meta's limits, or a video_url was not publicly reachable.";
      case "EXPIRED":
        return "It was not published within 24 hours of being created, so it can no longer be published. Create a new Reel.";
      default:
        return "Meta returned no recognized status.";
    }
  }

  function failure(data: Record<string, unknown>, warnings: string[]) {
    return { ...withWarnings(data, warnings), isError: true };
  }

  // Sends the file's bytes from `offset` to the end in one request to
  // rupload.facebook.com, timed to what is left of the call after reading
  // the file and aborted by a cancel. The record is marked "incomplete"
  // before sending and "complete" only on Meta's success reply, so it never
  // claims more than Meta confirmed. Anything short of that returns the
  // container id and what can be done next.
  async function uploadToContainer(rec: ReelView, offset: number, token: string, budget: CallBudget, signal: AbortSignal, warnings: string[]) {
    const containerId = rec.container_id;
    const path = rec.video_path!;
    const size = rec.file_size!;
    const continueText = `Continue with instagram_reel_upload (container_id ${containerId}, the same video_path), or check instagram_reel_status.`;
    const incomplete = (reason: string, state: UploadState, next = continueText, more: Record<string, unknown> = {}) =>
      failure(
        {
          error:
            `The upload to Reel container ${containerId} did not finish: ${reason.replace(/\.$/, "")}. The container exists and is not published; nothing is public. ` +
            `${next} Meta expires the container 24 hours after it was created.`,
          container_id: containerId,
          upload: state,
          ...more,
        },
        warnings
      );
    const before = rec.upload ?? "not started";

    if (signal.aborted) return incomplete("the call was canceled before the upload started", before);
    if (budget.requestTimeout(Number.POSITIVE_INFINITY, UPLOAD_TAIL_MS) === undefined) {
      return incomplete("this call's time ran out before the upload could start", before);
    }
    // The read gets the time the upload would have, and a cancel ends it.
    const readMs = budget.requestTimeout(Number.POSITIVE_INFINITY, UPLOAD_TAIL_MS)!;
    let file: VideoBytes;
    try {
      file = await readWithin(readVideoFile, path, signal, readMs);
    } catch (e) {
      if (signal.aborted) return incomplete("the call was canceled while the video file was being read, before any of it was sent", before);
      if (e instanceof ReadTimedOutError) return incomplete(`this call's time ran out while the video file was being read (${e.message}), before any of it was sent`, before);
      throw new Error(
        `video_path could not be read (${(e as NodeJS.ErrnoException)?.code ?? messageOf(e)}), so nothing was uploaded to container ${containerId}. The container is not published; nothing is public.`
      );
    }
    if (file.size !== size || file.mtimeMs !== rec.file_mtime_ms || file.bytes.length !== size) {
      throw new Error(
        `The file at video_path changed after container ${containerId} was created (its size or modification time differs), so nothing was uploaded. Create a new Reel from the file as it is now.`
      );
    }
    try {
      reels.update(containerId, () => ({ upload: "incomplete" }));
    } catch (e) {
      throw new Error(`Could not update the record of container ${containerId} (${messageOf(e)}), so nothing was uploaded.`);
    }
    // Taken after the read and the record write, so the time they took
    // counts against the call.
    const timeout = budget.requestTimeout(Number.POSITIVE_INFINITY, UPLOAD_TAIL_MS);
    if (timeout === undefined) return incomplete("this call's time ran out while the video file was being read, before any of it was sent", "incomplete");
    let reply: any;
    try {
      reply = await ruploadPost(ctx.fetch, ruploadUrl(ctx.apiVersion, containerId), file.bytes.subarray(offset), offset, size, token, timeout, signal);
    } catch (e) {
      if (e instanceof RequestTimedOutError) return await uploadTimedOut(e, timeout);
      const reason = e instanceof RequestCanceledError ? "the call was canceled during the upload" : messageOf(e);
      return withExplain(incomplete(reason, "incomplete"), e);
    }
    if (reply?.success !== true) {
      return incomplete(`Meta's reply did not confirm the upload (${redactedCut(JSON.stringify(reply) ?? "no body", 200)})`, "incomplete");
    }
    const out: Record<string, unknown> = { container_id: containerId, upload: "complete", bytes_sent: size - offset, file_size: size };
    try {
      reels.markUploaded(containerId);
    } catch (e) {
      warnings = [...warnings, `The upload finished, but its record could not be updated: ${messageOf(e)}`];
    }
    const statusTimeout = budget.requestTimeout(STATUS_TIMEOUT_MS);
    if (statusTimeout !== undefined && !signal.aborted) {
      try {
        const s = await containerStatus(containerId, token, statusTimeout);
        out.status_code = s.shown;
      } catch (e) {
        out.status_code = "not read";
        out.status_note = `The status could not be read: ${messageOf(e)}`;
      }
    }
    out.next = "Meta processes the video before it can be published. Check instagram_reel_status about once a minute until it is FINISHED, then call instagram_publish_reel.";
    return withWarnings(out, warnings);

    // An upload with no reply in its time says what that means: a repeat
    // gets no more time, so it helps only on a link fast enough for the
    // file; a second timeout for the container says it will not fit.
    async function uploadTimedOut(e: Error, timeoutMs: number) {
      let count: number | undefined;
      try {
        count = reels.update(containerId, (cur) => ({ upload_timeouts: (cur.upload_timeouts ?? 0) + 1 })).upload_timeouts;
      } catch {
        count = undefined;
      }
      const toSend = size - offset;
      const secs = timeoutMs / 1000;
      const reason =
        `${e.message.replace(/\.$/, "")}. The file is ${size} bytes${offset ? ` (${toSend} of them sent from byte ${offset})` : ""} and this call gave the upload ${secs} s; ` +
        `one call gives it at most about ${UPLOAD_MAX_MS / 1000} s`;
      const next =
        count !== undefined && count >= 2
          ? `Its upload has now timed out ${count} times: this file cannot be uploaded from a local path on this link. Host the file and create a new Reel with video_url.`
          : `A repeat only helps if this link can send the whole file within one call (about ${neededMbitPerS(toSend, UPLOAD_MAX_MS)} Mbit/s or faster); ` +
            `if it can, continue with instagram_reel_upload (container_id ${containerId}, the same video_path). Otherwise host the file and create the Reel with video_url.`;
      return incomplete(reason, "incomplete", next, { file_size: size, upload_time_s: secs, ...(count !== undefined ? { upload_timeouts: count } : {}) });
    }
  }

  // Adds the save-token command to an upload failure caused by an expired
  // or invalid token, as explain() does for other errors.
  function withExplain<T extends { content: Array<{ type: "text"; text: string }> }>(res: T, e: unknown): T {
    if (!(e instanceof InstagramApiError && e.code === 190)) return res;
    const data = JSON.parse(res.content[0].text);
    data.error = `${data.error}\nThen run: ${tokens.renewCommand()}`;
    return { ...res, content: [{ type: "text" as const, text: redact(JSON.stringify(data, null, 2), tokens.knownSecrets()) }] };
  }

  const RUPLOAD_SHOWN = (containerId: string) => `https://${RUPLOAD_HOST}/ig-api-upload/${ctx.apiVersion}/${containerId}`;

  function uploadRequest(path: string, size: number, offset: number, containerId: string) {
    return {
      step: "send the video bytes (once, in one request, never retried; the token goes in the Authorization header, shown here without it)",
      method: "POST",
      url: RUPLOAD_SHOWN(containerId),
      headers: { authorization: "OAuth {token, not shown}", offset: String(offset), file_size: String(size), "content-type": "application/octet-stream" },
      body: `${size - offset} bytes of ${path}, from byte ${offset}`,
    };
  }

  const REEL_TIME =
    `The call takes at most about ${PUBLISH_BUDGET_MS / 1000} s. `;

  server.registerTool(
    "instagram_reel_create",
    {
      description:
        "Start a Reel: create a Reel container (media_type=REELS) from a local video file (video_path) or a public URL (video_url), with an optional caption and cover. Does not publish: " +
        "Meta then processes the video for up to several minutes; check instagram_reel_status until it is FINISHED, then call instagram_publish_reel. " +
        "With video_path the server sends the file's bytes to rupload.facebook.com in one request, within this call's time (at most about 42 s): a file the link cannot send in that time cannot be uploaded from a local path, so host it and use video_url. " +
          "If the upload does not finish (cancel, network error, timeout), the result names the container and says whether continuing with instagram_reel_upload can help. Only one upload runs at a time. " +
        "With video_url, cover_url: Meta fetches the URL itself; this server never does. " +
        REEL_TIME +
        "Every container is recorded on this server, so instagram_reel_status with no container_id lists them even when a result was lost. " +
        `Reels: MP4 or MOV, at most 300 MB, 3 s to 15 min, 9:16 recommended. caption: at most ${PUBLISH_CAPTION_MAX} characters (UTF-16 code units), ${HASHTAG_MAX} hashtags and ${MENTION_MAX} @-mentions. ` +
        "thumb_offset (ms) picks a frame as the cover; cover_url overrides it. share_to_feed: also show in the feed. Needs instagram_content_publish. " +
        "Arguments other than those listed are refused. dry_run: true checks the inputs and returns the requests that would be sent, without sending any.",
      inputSchema: strictArgs({
        video_path: z.string().optional().describe("Absolute path to a local .mp4 or .mov file to upload"),
        video_url: z.string().optional().describe("Public https URL of the video, which Meta fetches (instead of video_path)"),
        caption: z.string().optional().describe(`Caption, at most ${PUBLISH_CAPTION_MAX} characters, ${HASHTAG_MAX} hashtags, ${MENTION_MAX} @-mentions`),
        cover_url: z.string().optional().describe("Public https URL of a cover image for the Reel (overrides thumb_offset)"),
        thumb_offset: z.number().int().min(0).max(THUMB_OFFSET_MAX_MS).optional().describe("Milliseconds into the video of the frame to use as the cover"),
        share_to_feed: z.boolean().optional().describe("Whether the Reel can also appear in the feed"),
        dry_run: z.boolean().optional().describe("Check inputs and show the requests without sending any (default false)"),
      }),
    },
    async ({ video_path, video_url, caption, cover_url, thumb_offset, share_to_feed, dry_run }, extra) => {
      const budget = new CallBudget(clock);
      const signal = extra.signal;
      try {
        if ((video_path === undefined) === (video_url === undefined)) {
          throw new Error(`Give exactly one of video_path (a local file this server uploads) or video_url (a public URL Meta fetches). ${NOTHING_SENT}`);
        }
        const file = video_path !== undefined ? validateVideoPath(video_path) : undefined;
        if (video_url !== undefined) validatePublicUrl("video_url", video_url);
        if (cover_url !== undefined) validatePublicUrl("cover_url", cover_url);
        if (caption !== undefined) validateCaption(caption);
        const params: Params = {
          media_type: "REELS",
          ...(file ? { upload_type: "resumable" } : { video_url }),
          caption,
          cover_url,
          thumb_offset,
          share_to_feed: share_to_feed === undefined ? undefined : String(share_to_feed),
        };
        const { creds, warnings } = tokens.get();
        const token = creds.access_token;
        const v = ctx.apiVersion;
        reels.ready(); // The record directory must be usable before a container is created.

        if (dry_run === true) {
          const accountId = creds.user_id ?? "{ig-user-id: looked up from the token when creating}";
          return withWarnings(
            {
              dry_run: true,
              nothing_sent: true,
              ...(file ? { file: { path: file.path, size: file.size }, upload_limit: uploadLimit(file.size) } : {}),
              requests: [
                { step: "create the Reel container", method: "POST", path: `/${v}/${accountId}/media`, params: sentParams(params) },
                ...(file ? [uploadRequest(file.path, file.size, 0, "{container-id}")] : []),
                { step: "read the container's status once, if the call's time allows", method: "GET", path: `/${v}/{container-id}`, params: { fields: "status_code,status" } },
              ],
              then: "Check instagram_reel_status until the container is FINISHED, then call instagram_publish_reel.",
            },
            warnings
          );
        }

        const slot = file ? takeUploadSlot(NOTHING_SENT) : undefined;
        try {
          if (signal.aborted) throw new Error(`The call was canceled before anything was sent, so nothing was created.`);
          const id = await userId(token, creds.user_id, lookupTimeout(budget));
          if (signal.aborted) throw new Error(`The call was canceled before the Reel container was created, so nothing was created.`);
          const createTimeout = budget.requestTimeout(CREATE_TIMEOUT_MS);
          if (createTimeout === undefined) throw new Error("This call's time ran out before the Reel container was created, so nothing was created.");

          // A Meta error reply means no container was made. Any other failure
          // leaves it unknown whether Meta made one; such a container has no
          // id here, is never published by this server, and expires.
          const unknownContainer =
            "If Meta created a container anyway, its id is unknown here: it is not public, this server will never publish it, and Meta expires it after 24 hours.";
          let created: any;
          try {
            created = await graphPost(ctx.fetch, url(`${id}/media`), params, token, createTimeout);
          } catch (e) {
            throw withMessage(
              e,
              e instanceof InstagramApiError
                ? `Creating the Reel container failed, so nothing was created: ${messageOf(e)}`
                : `Creating the Reel container failed: ${messageOf(e)}. ${unknownContainer}`
            );
          }
          const containerId = idOf(created);
          if (containerId === undefined || !/^\d+$/.test(containerId)) {
            throw new Error(`Meta's response to creating the Reel container had no numeric container id, so nothing more was sent. ${unknownContainer}`);
          }

          const rec: ReelRecord = {
            container_id: containerId,
            account_id: id,
            created_at: ctx.now().toISOString(),
            source: file ? "file" : "url",
            ...(file ? { video_path: file.path, file_size: file.size, file_mtime_ms: file.mtimeMs, upload: "not started" as const } : {}),
            caption: caption ?? "",
          };
          try {
            reels.add(rec);
          } catch (e) {
            throw new Error(
              `Reel container ${containerId} was created, but recording it failed (${messageOf(e)}), so nothing more was sent and this server will not publish it. It is not public, and Meta expires it after 24 hours.`
            );
          }

          if (!file) {
            const out: Record<string, unknown> = { container_id: containerId, source: "video_url" };
            const statusTimeout = budget.requestTimeout(STATUS_TIMEOUT_MS);
            if (statusTimeout !== undefined && !signal.aborted) {
              try {
                out.status_code = (await containerStatus(containerId, token, statusTimeout)).shown;
              } catch (e) {
                out.status_code = "not read";
                out.status_note = `The status could not be read: ${messageOf(e)}`;
              }
            }
            out.next = "Meta fetches and processes the video before it can be published. Check instagram_reel_status about once a minute until it is FINISHED, then call instagram_publish_reel.";
            return withWarnings(out, warnings);
          }

          slot!.containerId = containerId;
          return await uploadToContainer({ ...rec, publish: {} }, 0, token, budget, signal, warnings);
        } finally {
          releaseUploadSlot(slot);
        }
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "instagram_reel_upload",
    {
      description:
        "Continue sending a local video to a Reel container created by instagram_reel_create whose upload did not finish. Takes the same video_path; the file must be unchanged. " +
        "It first reads the container's status: FINISHED (the video arrived), PUBLISHED, ERROR or EXPIRED are reported and nothing is sent. Otherwise it sends the file from byte `offset` (default 0, the whole file) to the end in one request, with at most about 42 s, no more than the first try had: after a timeout it helps only if the link is now fast enough. " +
        "Meta documents `offset` as the first byte being sent; it does not document, for Instagram containers, how to read how much of an interrupted upload it kept, so the default resends everything. " +
        REEL_TIME +
        "Refuses a container this server has no record of, one created on another account, or one created from a video_url. Never publishes. Arguments other than those listed are refused. dry_run: true checks the inputs and returns the requests that would be sent, without sending any.",
      inputSchema: strictArgs({
        container_id: z.string().regex(/^\d+$/, "container_id must be a numeric container id").describe("The Reel container id from instagram_reel_create"),
        video_path: z.string().describe("Absolute path to the same local video file"),
        offset: z.number().int().min(0).optional().describe("First byte to send (default 0, the whole file)"),
        dry_run: z.boolean().optional().describe("Check inputs and show the requests without sending any (default false)"),
      }),
    },
    async ({ container_id, video_path, offset, dry_run }, extra) => {
      const budget = new CallBudget(clock);
      const signal = extra.signal;
      const from = offset ?? 0;
      try {
        const file = validateVideoPath(video_path);
        const { creds, warnings } = tokens.get();
        const token = creds.access_token;
        const refused = NOTHING_SENT;
        let rec = assertOwnRecord(container_id, reels.get(container_id), creds.user_id, refused);
        if (rec.source !== "file") throw new Error(`Container ${container_id} was created from a video_url, so there is nothing to upload. ${refused}`);
        if (rec.video_path !== file.path) {
          throw new Error(`Container ${container_id} was created for a different file (${rec.video_path}), so this one was not uploaded to it. ${refused}`);
        }
        if (file.size !== rec.file_size || file.mtimeMs !== rec.file_mtime_ms) {
          throw new Error(`The file at video_path changed after container ${container_id} was created (its size or modification time differs). Create a new Reel from the file as it is now. ${refused}`);
        }
        assertNotSentForPublish(container_id, rec.publish, refused);
        if (rec.upload === "complete") {
          throw new Error(`The upload to container ${container_id} already finished; Meta confirmed it. Check instagram_reel_status. ${refused}`);
        }
        if (from >= file.size) throw new Error(`offset ${from} is not before the end of the file (${file.size} bytes). ${refused}`);

        if (dry_run === true) {
          return withWarnings(
            {
              dry_run: true,
              nothing_sent: true,
              ...(creds.user_id ? {} : { note: "The credentials file records no account id, so the container's account is checked when the call runs." }),
              upload_limit: uploadLimit(file.size - from),
              requests: [
                { step: "read the container's status; send nothing unless it is IN_PROGRESS or has none", method: "GET", path: `/${ctx.apiVersion}/${container_id}`, params: { fields: "status_code,status" } },
                uploadRequest(file.path, file.size, from, container_id),
                { step: "read the container's status once, if the call's time allows", method: "GET", path: `/${ctx.apiVersion}/${container_id}`, params: { fields: "status_code,status" } },
              ],
            },
            warnings
          );
        }

        const slot = takeUploadSlot(refused);
        slot.containerId = container_id;
        try {
          if (signal.aborted) throw new Error(`The call was canceled before anything was sent, so nothing was uploaded to container ${container_id}.`);
          const id = await userId(token, creds.user_id, lookupTimeout(budget));
          rec = assertOwnRecord(container_id, reels.get(container_id), id, "Nothing was uploaded.");
          const statusTimeout = budget.requestTimeout(STATUS_TIMEOUT_MS);
          if (statusTimeout === undefined) throw new Error(`This call's time ran out before container ${container_id}'s status was read, so nothing was uploaded.`);
          let s;
          try {
            s = await containerStatus(container_id, token, statusTimeout);
          } catch (e) {
            throw withMessage(e, `Could not read the status of container ${container_id}, so nothing was uploaded: ${messageOf(e)}`);
          }
          if (s.code === "FINISHED") {
            try {
              reels.markUploaded(container_id);
            } catch {
              // The status read is the answer; the record only saves a later check.
            }
            throw new Error(`Container ${container_id} is already FINISHED: Meta has the whole video, so nothing was uploaded. Publish it with instagram_publish_reel.`);
          }
          if (s.code !== undefined && s.code !== "IN_PROGRESS") {
            throw new Error(`Container ${container_id} has status ${s.shown}, so nothing was uploaded. ${statusMeaning(s.code, rec)}`);
          }
          return await uploadToContainer(rec, from, token, budget, signal, warnings);
        } finally {
          releaseUploadSlot(slot);
        }
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "instagram_reel_status",
    {
      description:
        "Where a Reel container stands: Meta's status_code (IN_PROGRESS, FINISHED, ERROR, EXPIRED, PUBLISHED), Meta's status detail, what it means and what to do next, plus this server's record of it (created when, from a file or URL, whether the upload finished, whether a publish was sent and its outcome). " +
        "Sends no request that changes anything at Meta. For a publish whose outcome was unknown, a PUBLISHED status records it as published; a FINISHED status settles nothing, since it does not show that the publish request failed, so the container stays blocked. " +
        "For such a container (or a PUBLISHED one with no known media id) it also reads the account's recent media and looks for a Reel with the container's caption published after the container was created: live_check reports it with its media_id and permalink and records the container as published, or says it is not live yet (Meta's listing can lag; check again in a minute or two). It never publishes. " +
        "Meta suggests checking about once a minute, for up to 5 minutes. With no container_id, lists the Reel containers this server created for the account in the last 7 days, from its records only (no request to Meta beyond looking up the account when the credentials file does not record it). " +
        "Arguments other than those listed are refused.",
      inputSchema: strictArgs({
        container_id: z.string().regex(/^\d+$/, "container_id must be a numeric container id").optional().describe("The Reel container id; omit to list recorded containers"),
      }),
    },
    async ({ container_id }, extra) => {
      const budget = new CallBudget(clock);
      const signal = extra.signal;
      try {
        const { creds, warnings } = tokens.get();
        const token = creds.access_token;
        if (signal.aborted) throw new Error("The call was canceled before anything was sent.");
        const id = await userId(token, creds.user_id, lookupTimeout(budget));
        const describe = (r: ReelView) => {
          const publish = publishSummary(r.publish);
          return {
            container_id: r.container_id,
            created_at: r.created_at,
            expires_at: new Date(Date.parse(r.created_at) + CONTAINER_TTL_MS).toISOString(),
            source: r.source === "file" ? "video_path" : "video_url",
            ...(r.video_path ? { video_path: r.video_path, file_size: r.file_size } : {}),
            ...(r.upload ? { upload: r.upload } : {}),
            ...(publish ? { publish } : {}),
          };
        };
        if (container_id === undefined) {
          const { reels: all, unreadable } = reels.all();
          const mine = all.filter((r) => r.account_id === id);
          return withWarnings(
            {
              account_id: id,
              count: mine.length,
              reels: mine.map(describe).reverse(),
              ...(unreadable.length ? { unreadable_records: unreadable, note: `These record files in ${reels.dir} could not be read; fix or remove them.` } : {}),
            },
            warnings
          );
        }
        let rec = reels.get(container_id);
        if (signal.aborted) throw new Error(`The call was canceled before container ${container_id}'s status was read.`);
        const statusTimeout = budget.requestTimeout(STATUS_TIMEOUT_MS);
        if (statusTimeout === undefined) throw new Error(`This call's time ran out before container ${container_id}'s status was read.`);
        let s;
        try {
          s = await containerStatus(container_id, token, statusTimeout);
        } catch (e) {
          throw withMessage(e, `Could not read the status of container ${container_id}: ${messageOf(e)}`);
        }
        const resolved = rec && rec.account_id === id ? resolvePublish(container_id, rec, s.code) : undefined;
        if (resolved) rec = reels.get(container_id);
        let liveCheck: Record<string, unknown> | undefined;
        if (rec && rec.account_id === id && (publishBlocked(rec.publish) && !rec.publish.published?.media_id)) {
          liveCheck = await findLiveReel(rec, id, token, budget, signal);
          if (liveCheck.found === true) rec = reels.get(container_id);
        }
        const out: Record<string, unknown> = {
          container_id,
          status_code: s.shown,
          ...(s.status !== undefined ? { status: s.status } : {}),
          // A Reel found live supersedes whatever Meta's container status
          // would otherwise suggest (including "create a new Reel").
          meaning:
            liveCheck?.found === true
              ? `Live as media ${liveCheck.media_id}${liveCheck.permalink ? ` (${liveCheck.permalink})` : ""}, found among the account's recent media. It cannot be published again; do not post it again.`
              : statusMeaning(s.code, rec),
          // A Reel found live supersedes the "outcome unknown" text.
          ...(resolved && liveCheck?.found !== true ? { publish_outcome: resolved } : {}),
          ...(liveCheck ? { live_check: liveCheck } : {}),
        };
        if (rec) out.recorded = describe(rec);
        if (!rec) {
          out.note = "This server has no record of this container, so instagram_publish_reel will refuse it.";
        } else if (rec.account_id !== id) {
          out.note = `This container was created on Instagram account id ${rec.account_id}, not the account this server now uses (id ${id}), so instagram_publish_reel will refuse it.`;
        }
        return withWarnings(out, warnings);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // Learns what it can about a publish whose outcome is unknown from Meta's
  // status of the container: PUBLISHED records it as published. Any other
  // status reopens nothing: only Meta refusing the request shows that it
  // published nothing (publishRefused). Returns what was learned, if anything.
  function resolvePublish(containerId: string, rec: ReelView, code: string | undefined): string | undefined {
    const p = rec.publish;
    if (p.published) return undefined;
    if (code === "PUBLISHED") {
      reels.markPublished(containerId);
      return "Meta reports the container PUBLISHED; this server recorded it as published.";
    }
    if (!p.attempt || p.attempt.closed) return undefined;
    return `A publish request was sent at ${p.attempt.sent_at} and its outcome is unknown; Meta reports status ${code ?? "none"}, which does not show whether it went out. ${UNKNOWN_NEXT}`;
  }

  // Looks for the container's Reel among the account's recent media, for a
  // publish whose result was lost (or a PUBLISHED container with no known
  // media id): a Reel whose caption matches the container's, published
  // after the container was created. A match is recorded as published,
  // which only ever blocks the container further. Reads only; never
  // publishes. Meta's listing can lag behind a publish, so finding nothing
  // is reported as "not live yet", not as "not published".
  async function findLiveReel(rec: ReelView, accountId: string, token: string, budget: CallBudget, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (rec.caption === undefined) {
      return { found: "not checked", note: "This container's record does not hold its caption, so it cannot be matched against recent media. Check instagram_recent_media by hand." };
    }
    const timeout = budget.requestTimeout(LIVE_CHECK_TIMEOUT_MS);
    if (signal.aborted || timeout === undefined) {
      return { found: "not checked", note: "This call had no time left to read recent media. Call instagram_reel_status again." };
    }
    const since = Math.floor((Date.parse(rec.created_at) - CLOCK_SLACK_MS) / 1000);
    let body: any;
    try {
      body = await graphGet(
        ctx.fetch,
        url(`${accountId}/media`, { fields: "id,caption,timestamp,permalink,media_product_type", since, limit: LIVE_CHECK_LIMIT }),
        token,
        timeout,
        "publish"
      );
    } catch (e) {
      return { found: "not checked", note: `Recent media could not be read: ${messageOf(e)}. Call instagram_reel_status again.` };
    }
    const media = Array.isArray(body?.data) ? body.data : [];
    const matches = matchPublishedReel(media, rec.caption, rec.created_at);
    if (matches.length === 0) {
      const more =
        typeof body?.paging?.next === "string" && media.length >= LIVE_CHECK_LIMIT
          ? ` Only the newest ${media.length} posts since the container was created were checked; there may be more.`
          : "";
      return {
        found: false,
        note:
          `Not live yet: no Reel with this container's caption has appeared in the account's recent media since it was created.${more} ` +
          "Meta's listing can lag behind a publish, so check again in a minute or two with instagram_reel_status. This server still will not publish this container.",
      };
    }
    const first = matches[0];
    let note = `Live: a Reel with this container's caption was published at ${first.timestamp}.`;
    try {
      note += reels.markPublished(rec.container_id, first.media_id)
        ? " This server recorded the container as published."
        : " The container was already recorded as published, without this media id.";
    } catch (e) {
      note += ` Recording it as published failed (${messageOf(e)}); the container stays blocked anyway.`;
    }
    if (matches.length > 1) note += ` ${matches.length} Reels match; the earliest is shown, and the others are in other_matches.`;
    return {
      found: true,
      media_id: first.media_id,
      ...(first.permalink ? { permalink: first.permalink } : {}),
      timestamp: first.timestamp,
      ...(matches.length > 1 ? { other_matches: matches.slice(1) } : {}),
      note,
    };
  }

  // Records a refusal of media_publish that PUBLISH_DEFINITE_REFUSALS says
  // published nothing, which lets a later call publish the container, and
  // returns the error to report.
  function publishRefused(containerId: string, attempt: number, e: InstagramApiError): Error {
    let next = "Once the cause is fixed, instagram_publish_reel can publish this container.";
    try {
      reels.closeAttempt(containerId, attempt, {
        reason: "refused",
        at: ctx.now().toISOString(),
        error_code: e.code,
        ...(e.subcode !== undefined ? { error_subcode: e.subcode } : {}),
      });
    } catch (w) {
      next = `The refusal could not be recorded (${messageOf(w)}), so this server still counts the request's outcome as unknown and will not publish the container; create a new Reel.`;
    }
    return withMessage(e, `Meta refused the media_publish request for container ${containerId}, so nothing was published: ${messageOf(e)}\n${next}`);
  }

  server.registerTool(
    "instagram_publish_reel",
    {
      description:
        "Publish a Reel container that Meta reports FINISHED. **Posts publicly**, and cannot be undone through this server (it has no delete tool). " +
        "Refuses, saying which, a container this server did not create, one created on another account, one whose upload is still running, one already published or already sent for publishing (even if that outcome is unknown), and one whose status is not FINISHED (IN_PROGRESS: check again in about a minute). " +
          "A publish request Meta refused with an error that its documentation says publishes nothing (media not ready, daily publishing limit reached) does not count: the container can be published again. " +
        "Reads the status once, then sends one media_publish request; never retried, and no second one is sent for the container, by this call, a later one or another server process, unless Meta refused the first with an error that publishes nothing. " +
        `The call takes at most about ${PUBLISH_BUDGET_MS / 1000} s. A cancel before the publish request stops it with nothing published; after it, the request runs to its result. ` +
        "If the result says the outcome is unknown, the Reel may be live, and this server will not publish that container again: check instagram_reel_status (it records a PUBLISHED status) and instagram_recent_media. Counts toward Meta's 100 posts per 24 hours. Needs instagram_content_publish. " +
        "Arguments other than those listed are refused. dry_run: true checks the inputs and this server's record of the container, and returns the requests that would be sent, without sending any.",
      inputSchema: strictArgs({
        container_id: z.string().regex(/^\d+$/, "container_id must be a numeric container id").describe("The Reel container id from instagram_reel_create"),
        dry_run: z.boolean().optional().describe("Check inputs and show the requests without sending any (default false)"),
      }),
    },
    async ({ container_id, dry_run }, extra) => {
      const budget = new PublishBudget(clock);
      const signal = extra.signal;
      try {
        const { creds, warnings } = tokens.get();
        const token = creds.access_token;
        const notPublished = "Nothing was published.";
        const rec0 = assertOwnRecord(container_id, reels.get(container_id), creds.user_id, notPublished);
        assertNotSentForPublish(container_id, rec0.publish, notPublished);
        const v = ctx.apiVersion;

        if (dry_run === true) {
          const accountId = creds.user_id ?? "{ig-user-id: looked up from the token when publishing}";
          return withWarnings(
            {
              dry_run: true,
              nothing_sent: true,
              ...(creds.user_id ? {} : { note: "The credentials file records no account id, so the container's account is checked when the call runs." }),
              requests: [
                { step: "read the container's status; publish only if FINISHED", method: "GET", path: `/${v}/${container_id}`, params: { fields: "status_code,status" } },
                { step: "publish (once, never retried)", method: "POST", path: `/${v}/${accountId}/media_publish`, params: { creation_id: container_id } },
                { step: "read the published Reel", method: "GET", path: `/${v}/{media-id}`, params: { fields: PUBLISHED_FIELDS.join(",") } },
              ],
            },
            warnings
          );
        }

        if (uploadSlot?.containerId === container_id) {
          throw new Error(`An upload to container ${container_id} is still running on this server. Wait for its result, then check instagram_reel_status. ${notPublished}`);
        }
        if (publishInFlight) {
          throw new Error("Another publish call is still running on this server. Wait for its result, then check recent media before publishing again.");
        }
        publishInFlight = true;
        try {
          stopIfCanceled(signal, "before anything was sent");
          const id = await userId(token, creds.user_id, lookupTimeout(budget));
          assertOwnRecord(container_id, reels.get(container_id), id, notPublished);
          stopIfCanceled(signal, "before the container's status was read");
          const statusTimeout = budget.requestTimeout(STATUS_TIMEOUT_MS);
          if (statusTimeout === undefined) throw new Error(`This call's time ran out before container ${container_id}'s status was read. ${notPublished}`);
          let s;
          try {
            s = await containerStatus(container_id, token, statusTimeout);
          } catch (e) {
            throw withMessage(e, `Could not read the status of container ${container_id}, so it was not published: ${messageOf(e)}`);
          }
          switch (s.code) {
            case "FINISHED":
              break;
            case "IN_PROGRESS":
              throw new Error(`Container ${container_id} is not finished yet (status IN_PROGRESS), so it was not published. ${statusMeaning(s.code, reels.get(container_id))}`);
            case "PUBLISHED":
              throw new Error(`Container ${container_id} was already published (status PUBLISHED), so nothing was sent.`);
            default:
              throw new Error(`Container ${container_id} has status ${s.shown}, so it was not published. ${statusMeaning(s.code, undefined)}`);
          }
          stopIfCanceled(signal, { containerId: container_id, lastStatus: "FINISHED" });
          if (!budget.canPublish()) {
            throw new Error(`This call's time ran out before the publish request (last status FINISHED). ${notPublished} Call instagram_publish_reel again.`);
          }

          // The attempt is claimed by creating its marker exclusively before
          // sending, so no other call or server process can send one too.
          let attempt: number;
          try {
            attempt = reels.beginPublish(container_id, ctx.now().toISOString());
          } catch (e) {
            if (e instanceof BlockedError) throw blockedError(container_id, e.state, notPublished);
            throw new Error(`Could not record the publish of container ${container_id} before sending it (${messageOf(e)}), so it was not sent. ${notPublished}`);
          }

          let published: any;
          try {
            published = await graphPost(ctx.fetch, url(`${id}/media_publish`), { creation_id: container_id }, token, PUBLISH_POST_TIMEOUT_MS);
          } catch (e) {
            if (definitelyRefused(e)) throw publishRefused(container_id, attempt, e);
            throw publishOutcomeUnknown("reel", container_id, `failed: ${messageOf(e)}`, e);
          }
          const mediaId = idOf(published);
          if (mediaId === undefined) throw publishOutcomeUnknown("reel", container_id, "returned no media id");
          const notes: string[] = [];
          try {
            reels.markPublished(container_id, mediaId);
          } catch (e) {
            notes.push(`Published, but the record could not be updated: ${messageOf(e)}. Its publish marker still blocks a second publish of this container.`);
          }
          return withWarnings({ ...(await publishedResult(mediaId, container_id, token, budget)), ...(notes.length ? { notes } : {}) }, warnings);
        } finally {
          publishInFlight = false;
        }
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "instagram_post_comment",
    {
      description:
        "Post one comment, as the account, on one of the account's own posts or Reels (for example a first comment). **Posts publicly**; this server cannot delete it. " +
        "First reads the media's owner and refuses media that is not this account's, or whose owner Meta does not return. Sends one comment request; never retried. If the outcome is unknown, check the post's comments before trying again. " +
        `message: at most ${COMMENT_MAX} characters. ` +
        `The call takes at most about ${PUBLISH_BUDGET_MS / 1000} s. Needs instagram_manage_comments. ` +
        "Arguments other than those listed are refused. dry_run: true checks the inputs and returns the requests that would be sent, without sending any.",
      inputSchema: strictArgs({
        media_id: z.string().regex(/^\d+$/, "media_id must be a numeric Instagram media id").describe("The published post's or Reel's media id"),
        message: z.string().describe(`The comment text, at most ${COMMENT_MAX} characters`),
        dry_run: z.boolean().optional().describe("Check inputs and show the requests without sending any (default false)"),
      }),
    },
    async ({ media_id, message, dry_run }, extra) => {
      const budget = new CallBudget(clock);
      const signal = extra.signal;
      try {
        if (message.trim() === "") throw new Error(`message is empty. ${NOTHING_SENT}`);
        assertEncodable("message", message);
        if (textLength(message) > COMMENT_MAX) {
          throw new Error(`message is ${textLength(message)} characters (UTF-16 code units; an emoji counts as 2); the limit is ${COMMENT_MAX}. ${NOTHING_SENT}`);
        }
        const { creds, warnings } = tokens.get();
        const token = creds.access_token;
        const v = ctx.apiVersion;
        if (dry_run === true) {
          return withWarnings(
            {
              dry_run: true,
              nothing_sent: true,
              requests: [
                { step: "read the media's owner; comment only if it is this account", method: "GET", path: `/${v}/${media_id}`, params: { fields: "owner" } },
                { step: "post the comment (once, never retried)", method: "POST", path: `/${v}/${media_id}/comments`, params: { message } },
              ],
            },
            warnings
          );
        }
        if (commentInFlight) throw new Error(`Another comment call is still running on this server. Wait for its result. ${NOTHING_SENT}`);
        commentInFlight = true;
        try {
          if (signal.aborted) throw new Error("The call was canceled before anything was sent, so nothing was posted.");
          const id = await userId(token, creds.user_id, lookupTimeout(budget));
          const ownerTimeout = budget.requestTimeout(STATUS_TIMEOUT_MS);
          if (ownerTimeout === undefined) throw new Error("This call's time ran out before the media's owner was read, so nothing was posted.");
          let media: any;
          try {
            media = await graphGet(ctx.fetch, url(media_id, { fields: "owner" }), token, ownerTimeout, "comment");
          } catch (e) {
            throw withMessage(e, `Could not read the owner of media ${media_id}, so nothing was posted: ${messageOf(e)}`);
          }
          const ownerId = media?.owner?.id !== undefined && media?.owner?.id !== null ? String(media.owner.id) : undefined;
          if (ownerId === undefined) throw new Error(`Meta did not return the owner of media ${media_id}, so it could not be checked that it belongs to this account (id ${id}). Nothing was posted.`);
          if (ownerId !== id) throw new Error(`Media ${media_id} belongs to Instagram account id ${ownerId}, not the account this server uses (id ${id}). Nothing was posted.`);
          if (signal.aborted) throw new Error("The call was canceled before the comment was sent, so nothing was posted.");
          const postTimeout = budget.requestTimeout(PUBLISH_POST_TIMEOUT_MS);
          if (postTimeout === undefined) throw new Error("This call's time ran out before the comment was sent, so nothing was posted.");
          let posted: any;
          try {
            posted = await graphPostComment(ctx.fetch, url(`${media_id}/comments`), message, token, postTimeout);
          } catch (e) {
            throw withMessage(
              e,
              `Comment outcome unknown: the comment request on media ${media_id} failed: ${messageOf(e)}. It may or may not have been posted. Check the post's comments before trying again; this server never retries a comment.`
            );
          }
          const commentId = idOf(posted);
          if (commentId === undefined) {
            throw new Error(`Comment outcome unknown: the comment request on media ${media_id} returned no comment id. It may or may not have been posted. Check the post's comments before trying again.`);
          }
          return withWarnings({ commented: true, comment_id: commentId, media_id }, warnings);
        } finally {
          commentInFlight = false;
        }
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  return server;
}
