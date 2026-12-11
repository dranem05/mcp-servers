import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { expiryStatus, TokenManager } from "./credentials.js";
import { chooseAccount, listAssignedAccounts } from "./accounts.js";
import { buildUrl, FetchLike, graphGet, graphGetPaged, graphPost, InstagramApiError, Params, redact } from "./graph.js";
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
  validateAltText,
  validateCaption,
  validateImageUrl,
} from "./publish.js";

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

  type PublishKind = "image" | "story";
  const CHECK_RECENT: Record<PublishKind, string> = {
    image: "Check instagram_recent_media",
    story: "Check instagram_stories",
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
        `The post may or may not have gone out. ${CHECK_RECENT[kind]} before trying again; this server never retries publishing.`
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

      // The post is live from here on, so nothing below may report an error.
      const out: Record<string, unknown> = { published: true, media_id: mediaId, container_id: containerId };
      if (!/^\d+$/.test(mediaId)) {
        out.note = "Published. Meta returned a non-numeric media id, so its details were not read. Do not publish again.";
        return withWarnings(out, warnings);
      }
      // A whole millisecond, as AbortSignal.timeout requires.
      const detailsTimeout = Math.floor(Math.min(DETAILS_TIMEOUT_MS, budget.remaining()));
      if (detailsTimeout < MIN_REQUEST_MS) {
        out.note = "Published. Its details were not read because this call's time ran out. Do not publish again.";
        return withWarnings(out, warnings);
      }
      try {
        const details = await graphGet(ctx.fetch, url(mediaId, { fields: PUBLISHED_FIELDS.join(",") }), token, detailsTimeout, "publish");
        Object.assign(out, pick(details, PUBLISHED_FIELDS.filter((f) => f !== "id")));
      } catch (e) {
        out.note = `Published, but its details could not be read: ${messageOf(e)}. Do not publish again.`;
      }
      return withWarnings(out, warnings);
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

  return server;
}
