import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Readable } from "node:stream";
import { google } from "googleapis";
import { z } from "zod";
import { YouTubeAuth } from "./auth.js";
import { buildUpdatedSnippet, MAX_DESCRIPTION_LENGTH } from "./video-snippet.js";
import {
  assertVideoId,
  buildMetadataUpdate,
  buildPublishTimeUpdate,
  omittedFieldResetWarnings,
  PRIVACY_STATUSES,
  summarizeVideo,
  validateMetadataChanges,
} from "./video-metadata.js";
import { loadThumbnailFile } from "./thumbnail.js";
import { assertModeratorId } from "./moderators.js";
import {
  assertBroadcastId,
  assertChannelId,
  assertLatencyPreference,
  buildLatencyUpdate,
  LATENCY_PREFERENCES,
  liveChatIdOf,
} from "./broadcast.js";
import { defaultFetch, FetchLike, NoResponseError, apiError, readJson, redact, send } from "./http.js";
import { UploadStore } from "./upload-state.js";
import {
  buildSessionStart,
  chunkBytesFor,
  defaultReadAt,
  DEFAULT_CHUNK_MIB,
  inspectVideoFile,
  MAX_CHUNK_MIB,
  MAX_TAGS_LENGTH,
  parseZonedDateTime,
  PUBLISH_AT_MIN_LEAD_MS,
  ReadAt,
  tokenWithin,
  UPLOAD_BUDGET_MS,
  UploadBudget,
  validateVideoUpload,
  VideoUploader,
} from "./video-upload.js";
import { buildCaptionInsert, captionsListUrl, loadCaptionFile, MAX_CAPTION_NAME_BYTES, validateCaptionInput } from "./captions.js";
import { assertPlaylistId, playlistItemInsert, playlistItemsListUrl } from "./playlist.js";
import {
  assertPageSize,
  COMMENT_ORDERS,
  listChannelUploads,
  listVideoComments,
  MAX_THREADS_PAGE,
  MAX_UPLOADS_PAGE,
  MODERATION_STATUSES,
} from "./video-read.js";

export interface ServerContext {
  getAuth: () => YouTubeAuth;
  // Scopes granted on the current credentials, per the credentials file
  // (see auth.ts). Used for pre-flight scope checks on write tools.
  getScopes: () => string[];
  // The directory where the upload tools keep one record file per upload
  // (see upload-state.ts). The upload tools refuse to run without it.
  uploadDir?: string;
  // Test seams for the upload tools; real implementations by default.
  fetch?: FetchLike;
  // Milliseconds from a monotonic clock, for each call's time budget.
  clock?: () => number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => Date;
  // Reads a byte range of a video file.
  readAt?: ReadAt;
}

function textResult(data: unknown): { content: Array<{ type: "text"; text: string }> } {
  const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text" as const, text }] };
}

function errorResult(e: unknown): { content: Array<{ type: "text"; text: string }> } {
  const msg = e instanceof Error ? e.message : String(e);
  return textResult({ error: msg });
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function assertDate(name: string, value: string): void {
  if (!DATE_RE.test(value)) throw new Error(`${name} must be YYYY-MM-DD, got: ${value}`);
}

// Day-of-week for a YYYY-MM-DD string, 0=Sunday..6=Saturday (UTC-safe).
function dow(dateStr: string): number {
  return new Date(`${dateStr}T00:00:00Z`).getUTCDay();
}

function addDays(dateStr: string, days: number): string {
  const d = new Date(`${dateStr}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

// Monday of the week containing dateStr.
function mondayOf(dateStr: string): string {
  return addDays(dateStr, -((dow(dateStr) + 6) % 7));
}

// OAuth scopes for the write tools, per each method's documented scope
// list. `comments.insert`/`comments.update` accept exactly one scope
// (force-ssl); `videos.update` accepts youtube, youtubepartner or force-ssl;
// `thumbnails.set` and `videos.insert` also accept youtube.upload;
// `liveBroadcasts.update`, `liveChatModerators.insert` and
// `liveChatModerators.delete` accept youtube or force-ssl;
// `playlistItems.insert` accepts youtube, youtubepartner or force-ssl;
// `captions.insert` accepts only youtubepartner or force-ssl. See each
// tool's assertScope() call.
const SCOPE_FORCE_SSL = "https://www.googleapis.com/auth/youtube.force-ssl";
const SCOPE_YOUTUBE = "https://www.googleapis.com/auth/youtube";
const SCOPE_YOUTUBE_PARTNER = "https://www.googleapis.com/auth/youtubepartner";
const SCOPE_YOUTUBE_UPLOAD = "https://www.googleapis.com/auth/youtube.upload";

// Fails fast with an actionable message when the current credentials lack
// a required scope, instead of letting the API return an opaque 403 after
// a round trip.
function assertScope(scopes: string[], acceptable: string[], action: string): void {
  if (acceptable.some((s) => scopes.includes(s))) return;
  throw new Error(
    `${action} requires one of these OAuth scopes: ${acceptable.join(", ")}. ` +
      `Granted scopes on this credential: ${scopes.length ? scopes.join(", ") : "none recorded"}. ` +
      `Re-mint the token with a write scope included, then retry.`
  );
}

// Reword a 403 from a comment write as an ownership hint — YouTube only
// allows editing/moderating comments the authorized channel authored.
function wrapOwnershipError(e: unknown): unknown {
  const msg = e instanceof Error ? e.message : String(e);
  if (/403/.test(msg) || /forbidden/i.test(msg)) {
    return new Error(
      `${msg}\nLikely cause: this comment was not authored by the authorized channel — YouTube only allows editing your own comments.`
    );
  }
  return e;
}

export function createServer(ctx: ServerContext): McpServer {
  const server = new McpServer({
    name: "youtube-mcp",
    version: "0.1.0",
  });

  const dataApi = () => google.youtube({ version: "v3", auth: ctx.getAuth() });
  const analyticsApi = () => google.youtubeAnalytics({ version: "v2", auth: ctx.getAuth() });

  // The channel ID of the authorized identity, for the video-ownership
  // check in youtube_video_update_description.
  async function getOwnChannelId(): Promise<string | undefined> {
    const res = await dataApi().channels.list({ mine: true, part: ["id"] });
    return res.data.items?.[0]?.id ?? undefined;
  }

  // Refuses a write to a video or broadcast published by a channel other
  // than the authorized one, with the same semantics as the check in
  // youtube_video_update_description.
  async function assertOwnedBy(resourceChannelId: string | null | undefined, kind: string, id: string): Promise<void> {
    const ownChannelId = await getOwnChannelId();
    if (ownChannelId && resourceChannelId && resourceChannelId !== ownChannelId) {
      throw new Error(
        `${kind} ${id} belongs to channel ${resourceChannelId}, not the authorized channel (${ownChannelId}). Refusing to update a ${kind.toLowerCase()} this credential does not own.`
      );
    }
  }

  async function fetchVideo(videoId: string, part: string[]) {
    const res = await dataApi().videos.list({ part, id: [videoId] });
    const video = res.data.items?.[0];
    if (!video) {
      throw new Error(
        `videos.list returned nothing for id ${videoId}: the video does not exist, is not visible to this credential, or the ID is wrong.`
      );
    }
    return video;
  }

  async function fetchBroadcast(broadcastId: string, part: string[]) {
    const res = await dataApi().liveBroadcasts.list({ part, id: [broadcastId] });
    const broadcast = res.data.items?.[0];
    if (!broadcast) {
      throw new Error(
        `liveBroadcasts.list returned nothing for id ${broadcastId}: it is not a live broadcast, does not belong to the authorized channel, or the ID is wrong.`
      );
    }
    return broadcast;
  }

  server.tool(
    "youtube_channel_stats",
    "Lifetime stats snapshot for the authorized channel: subscriber count, total views, video count",
    {},
    async () => {
      try {
        const res = await dataApi().channels.list({
          mine: true,
          part: ["snippet", "statistics"],
        });
        const ch = res.data.items?.[0];
        if (!ch) return textResult({ error: "No channel found for the authorized identity." });
        return textResult({
          channelId: ch.id,
          title: ch.snippet?.title,
          subscribers: ch.statistics?.subscriberCount,
          totalViews: ch.statistics?.viewCount,
          videos: ch.statistics?.videoCount,
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_analytics_query",
    "Raw YouTube Analytics API query against the authorized channel (ids=channel==MINE). Dates are in the channel's timezone. Useful metrics: views, estimatedMinutesWatched, averageViewDuration, subscribersGained, subscribersLost, impressions (if available), likes, comments, shares.",
    {
      startDate: z.string().describe("YYYY-MM-DD (inclusive)"),
      endDate: z.string().describe("YYYY-MM-DD (inclusive)"),
      metrics: z.string().describe("Comma-separated metrics, e.g. 'views,estimatedMinutesWatched,subscribersGained,subscribersLost'"),
      dimensions: z.string().optional().describe("Comma-separated dimensions, e.g. 'day' or 'video'"),
      filters: z.string().optional().describe("Analytics API filters expression, e.g. 'video==VIDEO_ID'"),
      sort: z.string().optional().describe("Comma-separated sort fields, e.g. 'day' or '-views'"),
      maxResults: z.number().optional().describe("Row cap (API default applies if omitted)"),
    },
    async ({ startDate, endDate, metrics, dimensions, filters, sort, maxResults }) => {
      try {
        assertDate("startDate", startDate);
        assertDate("endDate", endDate);
        const res = await analyticsApi().reports.query({
          ids: "channel==MINE",
          startDate,
          endDate,
          metrics,
          dimensions,
          filters,
          sort,
          maxResults,
        });
        return textResult({
          columnHeaders: res.data.columnHeaders?.map((h) => h.name),
          rows: res.data.rows ?? [],
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_weekly_metrics",
    "Weekly (Mon–Sun) channel metrics: views, watch minutes, subscribers gained/lost/net per week. One row per week; weeks whose Sunday is in the future or beyond available data are flagged partial.",
    {
      startMonday: z.string().describe("YYYY-MM-DD, must be a Monday"),
      endDate: z.string().optional().describe("YYYY-MM-DD (inclusive); defaults to yesterday"),
    },
    async ({ startMonday, endDate }) => {
      try {
        assertDate("startMonday", startMonday);
        if (dow(startMonday) !== 1) {
          throw new Error(`startMonday ${startMonday} is not a Monday (Monday of that week: ${mondayOf(startMonday)})`);
        }
        const yesterday = addDays(new Date().toISOString().slice(0, 10), -1);
        const end = endDate ?? yesterday;
        assertDate("endDate", end);

        const res = await analyticsApi().reports.query({
          ids: "channel==MINE",
          startDate: startMonday,
          endDate: end,
          metrics: "views,estimatedMinutesWatched,subscribersGained,subscribersLost",
          dimensions: "day",
          sort: "day",
        });

        type Week = {
          weekStart: string;
          views: number;
          watchMinutes: number;
          subsGained: number;
          subsLost: number;
          netSubs: number;
          daysWithData: number;
          partial?: boolean;
        };
        const weeks = new Map<string, Week>();
        for (const row of res.data.rows ?? []) {
          const [day, views, mins, gained, lost] = row as [string, number, number, number, number];
          const wk = mondayOf(day);
          const w =
            weeks.get(wk) ??
            ({ weekStart: wk, views: 0, watchMinutes: 0, subsGained: 0, subsLost: 0, netSubs: 0, daysWithData: 0 } as Week);
          w.views += views;
          w.watchMinutes += mins;
          w.subsGained += gained;
          w.subsLost += lost;
          w.netSubs = w.subsGained - w.subsLost;
          w.daysWithData += 1;
          weeks.set(wk, w);
        }

        // Emit every Monday in range, including zero weeks the API returned no rows for.
        const out: Week[] = [];
        for (let wk = startMonday; wk <= end; wk = addDays(wk, 7)) {
          const w =
            weeks.get(wk) ??
            ({ weekStart: wk, views: 0, watchMinutes: 0, subsGained: 0, subsLost: 0, netSubs: 0, daysWithData: 0 } as Week);
          if (addDays(wk, 6) > end) w.partial = true;
          out.push(w);
        }
        return textResult({ endDate: end, weeks: out });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_comment_post",
    "Post a new top-level comment on a video, as the authorized channel. " +
      "There is no API to pin a comment — pinning is a YouTube Studio-only action with no `commentThreads`/`comments` equivalent in the Data API. " +
      "If you need this comment pinned, post it here, then pin it by hand in Studio; youtube_comments_list reads the posted text back but cannot show whether it is pinned. " +
      "Requires the youtube.force-ssl OAuth scope.",
    {
      videoId: z.string().describe("Target video ID"),
      text: z.string().min(1).describe("Comment text (plain text; YouTube renders basic line breaks)"),
    },
    async ({ videoId, text }) => {
      try {
        assertScope(ctx.getScopes(), [SCOPE_FORCE_SSL], "Posting a comment");
        const res = await dataApi().commentThreads.insert({
          part: ["snippet"],
          requestBody: {
            snippet: {
              videoId,
              topLevelComment: { snippet: { textOriginal: text } },
            },
          },
        });
        return textResult({
          commentThreadId: res.data.id,
          topLevelCommentId: res.data.snippet?.topLevelComment?.id,
          videoId,
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_comment_reply",
    "Reply to an existing top-level comment, as the authorized channel. Requires the youtube.force-ssl OAuth scope.",
    {
      parentId: z.string().describe("ID of the top-level comment to reply to"),
      text: z.string().min(1).describe("Reply text"),
    },
    async ({ parentId, text }) => {
      try {
        assertScope(ctx.getScopes(), [SCOPE_FORCE_SSL], "Replying to a comment");
        const res = await dataApi().comments.insert({
          part: ["snippet"],
          requestBody: { snippet: { parentId, textOriginal: text } },
        });
        return textResult({ commentId: res.data.id, parentId });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_comment_update",
    "Edit the text of a comment the authorized channel authored (top-level comment or reply). YouTube rejects edits to comments authored by other users. Requires the youtube.force-ssl OAuth scope.",
    {
      commentId: z.string().describe("ID of the comment to edit"),
      text: z.string().min(1).describe("New comment text, replacing the existing text"),
    },
    async ({ commentId, text }) => {
      try {
        assertScope(ctx.getScopes(), [SCOPE_FORCE_SSL], "Editing a comment");
        const res = await dataApi().comments.update({
          part: ["snippet"],
          requestBody: { id: commentId, snippet: { textOriginal: text } },
        });
        return textResult({ commentId: res.data.id });
      } catch (e) {
        return errorResult(wrapOwnershipError(e));
      }
    }
  );

  server.tool(
    "youtube_video_update_description",
    "Replace a video's description, preserving every other snippet field (title, categoryId, tags, defaultLanguage, defaultAudioLanguage). " +
      "This is a strict read-modify-write: videos.update replaces the whole `snippet` part, so a naive description-only payload would silently wipe the rest. " +
      `Rejects videos the authorized channel does not own, and descriptions over ${MAX_DESCRIPTION_LENGTH} characters, before calling the API. ` +
      "If the read lacked snippet.defaultAudioLanguage, YouTube resets it to en-US; the result's `warnings` says so when that happens. " +
      "Per-language localized descriptions in the video's `localizations` are untouched by this call (a snippet-only update cannot reach them) and are reported back if present, so a stale localized override doesn't go unnoticed. " +
      "Requires a write-capable OAuth scope (youtube, youtube.force-ssl, or youtubepartner).",
    {
      videoId: z.string().describe("Target video ID"),
      description: z
        .string()
        .max(MAX_DESCRIPTION_LENGTH)
        .describe(`New description text, up to ${MAX_DESCRIPTION_LENGTH} characters`),
    },
    async ({ videoId, description }) => {
      try {
        assertScope(
          ctx.getScopes(),
          [SCOPE_YOUTUBE, SCOPE_FORCE_SSL, SCOPE_YOUTUBE_PARTNER],
          "Updating a video description"
        );

        const lookup = await dataApi().videos.list({
          part: ["snippet", "status", "localizations"],
          id: [videoId],
        });
        const video = lookup.data.items?.[0];
        if (!video || !video.snippet) {
          throw new Error(
            `videos.list returned no snippet for id ${videoId} — the video does not exist, is not visible to this credential, or the ID is wrong. Refusing to update without a snippet to preserve.`
          );
        }

        const ownChannelId = await getOwnChannelId();
        if (ownChannelId && video.snippet.channelId && video.snippet.channelId !== ownChannelId) {
          throw new Error(
            `Video ${videoId} belongs to channel ${video.snippet.channelId}, not the authorized channel (${ownChannelId}). Refusing to update a video this credential does not own.`
          );
        }

        const mergedSnippet = buildUpdatedSnippet(video.snippet, description);
        const request = { part: ["snippet"], requestBody: { id: videoId, snippet: mergedSnippet } };
        const warnings = omittedFieldResetWarnings(request);

        const res = await dataApi().videos.update(request);

        const localizedLanguages = Object.keys(video.localizations ?? {});

        return textResult({
          videoId: res.data.id,
          title: res.data.snippet?.title,
          description: res.data.snippet?.description,
          categoryId: res.data.snippet?.categoryId,
          tags: res.data.snippet?.tags,
          ...(warnings.length ? { warnings } : {}),
          ...(localizedLanguages.length
            ? {
                localizationsNotUpdated: {
                  languages: localizedLanguages,
                  note: "This video has per-language localized descriptions for these language codes. This call only updates the default-language snippet description; the localized overrides are unchanged and may now be stale relative to it.",
                },
              }
            : {}),
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_video_get",
    "Read a video's current metadata: title, the full description text and its length, categoryId, tags, privacyStatus, publishAt, made-for-kids flags, recordingDate, channelId, and (for live or scheduled streams) liveStreamingDetails including activeLiveChatId. " +
      "Works for private and scheduled videos of the authorized channel; to find a video's ID, use youtube_channel_uploads. " +
      "Read-only. Use it to verify any video write by reading the result back.",
    {
      videoId: z.string().describe("Target video ID"),
    },
    async ({ videoId }) => {
      try {
        assertVideoId("videoId", videoId);
        const video = await fetchVideo(videoId, [
          "snippet",
          "status",
          "recordingDetails",
          "liveStreamingDetails",
          "contentDetails",
        ]);
        return textResult({
          ...summarizeVideo(video),
          description: video.snippet?.description ?? undefined,
          tags: video.snippet?.tags ?? [],
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "youtube_channel_uploads",
    {
      description:
        "List the authorized channel's uploads, newest upload first, including private, unlisted and scheduled videos (a scheduled video shows privacyStatus private and its publishAt). " +
        "Each entry gives videoId, title, privacyStatus, publishAt, publishedAt (the upload time for a video not yet public), uploadStatus, duration and liveBroadcastContent. " +
        "Pass nextPageToken back as pageToken for older uploads. Costs 3 quota units per page. Read-only.",
      inputSchema: {
        maxResults: z.number().int().optional().describe(`Videos per page, 1-${MAX_UPLOADS_PAGE} (default 25)`),
        pageToken: z.string().optional().describe("nextPageToken from a previous call"),
      },
    },
    async ({ maxResults, pageToken }, extra) => {
      try {
        assertPageSize("maxResults", maxResults, MAX_UPLOADS_PAGE);
        return textResult(await listChannelUploads(dataApi(), { maxResults, pageToken }, { signal: extra.signal }));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.registerTool(
    "youtube_comments_list",
    {
      description:
        "List a video's top-level comments, newest first by default, each with all its replies: comment ID, author display name and channel ID, plain text, publish and edit times, like count, and byChannelOwner (true when the video's own channel wrote it). " +
        "Use it to confirm a posted comment or reply by reading it back. " +
        "Threads with more replies than YouTube returns inline cost one extra request per 100 replies. " +
        "The call stops making requests after about 40 s or on cancel and returns what it has; threads whose replies were not all fetched carry repliesComplete: false. " +
        "moderationStatus heldForReview or likelySpam lists comments waiting for the owner's review (owner only). " +
        "Pinning is not visible here: the YouTube Data API has no field or method for pinned comments, so whether a comment is pinned can only be seen on the watch page or in YouTube Studio, and pinning is done by hand in Studio. " +
        "Costs 1 quota unit per request. Read-only.",
      inputSchema: {
        videoId: z.string().describe("Target video ID"),
        maxResults: z.number().int().optional().describe(`Threads per page, 1-${MAX_THREADS_PAGE} (default 20)`),
        pageToken: z.string().optional().describe("nextPageToken from a previous call"),
        order: z.enum(COMMENT_ORDERS).optional().describe("time (default, newest first) or relevance"),
        moderationStatus: z.enum(MODERATION_STATUSES).optional().describe("published (default), heldForReview or likelySpam"),
      },
    },
    async ({ videoId, maxResults, pageToken, order, moderationStatus }, extra) => {
      try {
        assertVideoId("videoId", videoId);
        assertPageSize("maxResults", maxResults, MAX_THREADS_PAGE);
        return textResult(await listVideoComments(dataApi(), { videoId, maxResults, pageToken, order, moderationStatus }, { signal: extra.signal }));
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_video_update_metadata",
    "Change one or more of a video's title, privacyStatus, categoryId, selfDeclaredMadeForKids, or recordingDate, leaving everything else as it is. " +
      "videos.update replaces each part it is sent whole, so this reads the video first and re-sends every other field of each touched part unchanged; parts with no change are not sent. " +
      "recordingDate takes a date (YYYY-MM-DD) or an ISO 8601 date-time with a timezone; YouTube stores the date only, and the date is taken as written (the time and offset are ignored, so 2026-01-31T21:00:00-05:00 stores 2026-01-31). Any update that sends recordingDetails also clears the deprecated recordingDetails location fields, which YouTube no longer accepts. " +
      "When the read lacked a field YouTube resets on omission (snippet.defaultAudioLanguage to en-US; status.embeddable and status.publicStatsViewable to false; status.license to youtube) in a part being sent, the update still goes ahead and the result's `warnings` names each reset. " +
      "Rejects, before calling the API: no fields passed, a title over 100 characters or containing < or >, an unknown privacyStatus, a non-numeric categoryId, a malformed recordingDate, videos the authorized channel does not own, and moving a scheduled (publishAt) video to public or unlisted. " +
      "Requires a write-capable OAuth scope (youtube, youtube.force-ssl, or youtubepartner).",
    {
      videoId: z.string().describe("Target video ID"),
      title: z.string().optional().describe("New title, 1-100 characters, no < or >"),
      privacyStatus: z.enum(PRIVACY_STATUSES).optional().describe("public, unlisted, or private"),
      categoryId: z.string().optional().describe('Numeric YouTube video category ID, e.g. "22"'),
      selfDeclaredMadeForKids: z.boolean().optional().describe("Whether the channel declares the video made for kids"),
      recordingDate: z
        .string()
        .optional()
        .describe("Date (2026-01-31) or ISO 8601 date-time with timezone; only the date as written is stored"),
    },
    async ({ videoId, title, privacyStatus, categoryId, selfDeclaredMadeForKids, recordingDate }) => {
      try {
        assertVideoId("videoId", videoId);
        const changes = { title, privacyStatus, categoryId, selfDeclaredMadeForKids, recordingDate };
        validateMetadataChanges(changes);
        assertScope(
          ctx.getScopes(),
          [SCOPE_YOUTUBE, SCOPE_FORCE_SSL, SCOPE_YOUTUBE_PARTNER],
          "Updating video metadata"
        );

        const video = await fetchVideo(videoId, ["snippet", "status", "recordingDetails"]);
        await assertOwnedBy(video.snippet?.channelId, "Video", videoId);

        const request = buildMetadataUpdate(video, changes);
        const warnings = omittedFieldResetWarnings(request);
        const res = await dataApi().videos.update(request);

        return textResult({
          videoId: res.data.id,
          partsSent: request.part,
          title: res.data.snippet?.title,
          categoryId: res.data.snippet?.categoryId,
          privacyStatus: res.data.status?.privacyStatus,
          publishAt: res.data.status?.publishAt,
          selfDeclaredMadeForKids: res.data.status?.selfDeclaredMadeForKids,
          recordingDate: res.data.recordingDetails?.recordingDate,
          ...(warnings.length ? { warnings } : {}),
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // How far ahead a new publish time must be, so a typo or a stale clock
  // never schedules a video into the past, which would publish it at once.
  const SET_PUBLISH_TIME_MIN_LEAD_MS = 2 * 60_000;

  server.tool(
    "youtube_video_set_publish_time",
    "Set, change or clear the scheduled publish time (status.publishAt) of a private video of the authorized channel. YouTube keeps a scheduled video private until that time, then makes it public. " +
      "publishAt takes an ISO 8601 date-time with a timezone at least 2 minutes ahead; null clears the schedule and leaves the video private. " +
      "Every other status field is re-sent unchanged (videos.update replaces the status part whole). The result reports the publish time before and the one in the update's response, and says if it differs from what was asked. " +
      "YouTube's reads and answers can lag a write to the same video made a few seconds earlier, so leave about 15 s between writes to one video, and when the result says it differs, check again with youtube_video_get after that long. " +
      "Refuses a video that is not private (public or unlisted videos have no schedule), a video the authorized channel does not own, and a malformed or near or past time. Costs 50 quota units plus 2 for the reads (video and channel). " +
      "Requires a write-capable OAuth scope (youtube, youtube.force-ssl, or youtubepartner).",
    {
      videoId: z.string().describe("Target video ID"),
      publishAt: z
        .string()
        .nullable()
        .describe("New publish time, ISO 8601 with timezone (2027-01-05T17:00:00Z), at least 2 minutes ahead; null to clear the schedule"),
    },
    async ({ videoId, publishAt }) => {
      try {
        assertVideoId("videoId", videoId);
        let wanted: string | null = null;
        if (publishAt !== null) {
          const at = parseZonedDateTime(publishAt);
          if (at === undefined) {
            throw new Error(
              `publishAt must be an ISO 8601 date-time with a timezone (2027-01-05T17:00:00Z or 2027-01-05T12:00:00-05:00), or null to clear, got: ${JSON.stringify(publishAt)}. Nothing was changed.`
            );
          }
          const lead = at - now().getTime();
          if (lead < SET_PUBLISH_TIME_MIN_LEAD_MS) {
            throw new Error(
              `publishAt ${publishAt} is ${lead < 0 ? "in the past" : "less than 2 minutes from now"}; a time that has passed publishes the video at once. Nothing was changed.`
            );
          }
          wanted = new Date(at).toISOString();
        }
        assertScope(ctx.getScopes(), [SCOPE_YOUTUBE, SCOPE_FORCE_SSL, SCOPE_YOUTUBE_PARTNER], "Setting a publish time");

        const video = await fetchVideo(videoId, ["snippet", "status"]);
        await assertOwnedBy(video.snippet?.channelId, "Video", videoId);
        const before = video.status?.publishAt ?? null;
        const request = buildPublishTimeUpdate(video, wanted);
        const warnings = omittedFieldResetWarnings(request);
        // The update's response carries the stored status. A videos.list
        // right after the write can still return the earlier state.
        const res = await dataApi().videos.update(request);
        const after = res.data.status;
        const stored = after?.publishAt ?? null;
        const matches = wanted === null ? stored === null : stored !== null && Date.parse(stored) === Date.parse(wanted);
        return textResult({
          videoId,
          privacyStatus: after?.privacyStatus,
          publishAtBefore: before,
          publishAt: stored,
          ...(matches
            ? {}
            : {
                differs:
                  wanted === null
                    ? `YouTube's answer still shows publishAt ${stored} after the clear was sent. Its answers can lag a write made seconds earlier; check with youtube_video_get in about 15 s.`
                    : `YouTube's answer shows publishAt ${stored}, not ${wanted} as requested. Its answers can lag a write made seconds earlier; check with youtube_video_get in about 15 s.`,
              }),
          ...(warnings.length ? { warnings } : {}),
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_video_set_thumbnail",
    "Upload a local JPEG or PNG as a video's custom thumbnail. " +
      "Rejects, before calling the API: a relative path, a missing file, a file that is not a JPEG or PNG (by its signature bytes, not its extension), a file over 2 MiB, and videos the authorized channel does not own. " +
      "Custom thumbnails need a channel that YouTube allows to use them; otherwise the API returns 403. " +
      "Requires a write-capable OAuth scope (youtube, youtube.force-ssl, youtubepartner, or youtube.upload).",
    {
      videoId: z.string().describe("Target video ID"),
      filePath: z.string().describe("Absolute path to a local JPEG or PNG file, at most 2 MiB"),
    },
    async ({ videoId, filePath }) => {
      try {
        assertVideoId("videoId", videoId);
        const file = loadThumbnailFile(filePath);
        assertScope(
          ctx.getScopes(),
          [SCOPE_YOUTUBE, SCOPE_FORCE_SSL, SCOPE_YOUTUBE_PARTNER, SCOPE_YOUTUBE_UPLOAD],
          "Setting a video thumbnail"
        );

        const video = await fetchVideo(videoId, ["snippet"]);
        await assertOwnedBy(video.snippet?.channelId, "Video", videoId);

        const res = await dataApi().thumbnails.set({
          videoId,
          // Upload the exact bytes that were checked, not a fresh read.
          media: { mimeType: file.mimeType, body: Readable.from(file.data) },
        });

        return textResult({
          videoId,
          uploadedBytes: file.sizeBytes,
          mimeType: file.mimeType,
          thumbnails: res.data.items?.[0],
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_broadcast_update",
    "Set a live broadcast's latency preference (normal, low, or ultraLow), leaving its other contentDetails settings as they are. " +
      "A broadcast's ID is the same as its video's ID. " +
      "Reads the broadcast first and re-sends the rest of contentDetails unchanged, since the API requires the monitor-stream settings on every update and turns captions off if they are omitted. " +
      "Rejects, before calling the API: an unknown latency value, a broadcast already testing, live, or complete (YouTube locks latency once testing starts), low or ultraLow on a broadcast with a nonzero stream delay, ultraLow on a broadcast with closed captions, and broadcasts the authorized channel does not own. " +
      "Requires the youtube or youtube.force-ssl OAuth scope.",
    {
      broadcastId: z.string().describe("Live broadcast ID (the same as the broadcast's video ID)"),
      latencyPreference: z.enum(LATENCY_PREFERENCES).describe("normal, low, or ultraLow"),
    },
    async ({ broadcastId, latencyPreference }) => {
      try {
        assertBroadcastId(broadcastId);
        assertLatencyPreference(latencyPreference);
        assertScope(ctx.getScopes(), [SCOPE_YOUTUBE, SCOPE_FORCE_SSL], "Updating a live broadcast");

        const broadcast = await fetchBroadcast(broadcastId, ["snippet", "contentDetails", "status"]);
        await assertOwnedBy(broadcast.snippet?.channelId, "Broadcast", broadcastId);

        if (broadcast.contentDetails?.latencyPreference === latencyPreference) {
          return textResult({ broadcastId, latencyPreference, changed: false });
        }

        const request = buildLatencyUpdate(broadcast, latencyPreference);
        const res = await dataApi().liveBroadcasts.update(request);

        return textResult({
          broadcastId: res.data.id,
          changed: true,
          latencyPreference: res.data.contentDetails?.latencyPreference,
          previousLatencyPreference: broadcast.contentDetails?.latencyPreference,
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_chat_moderator_add",
    "Make a channel a live-chat moderator, using a broadcast's live chat to place the request. " +
      "Per the API, the moderator role applies to all live chats on the channel that owns the chat, not only this broadcast. " +
      "Adding a channel that is already a moderator succeeds and returns the existing moderator. " +
      "Fails before the insert when the broadcast has no live chat (chat disabled, or the broadcast has completed). " +
      "Requires the youtube or youtube.force-ssl OAuth scope.",
    {
      broadcastId: z.string().describe("Live broadcast ID (the same as the broadcast's video ID) whose chat to use"),
      channelId: z.string().describe('Channel ID of the new moderator: 24 characters starting with "UC", not a @handle'),
    },
    async ({ broadcastId, channelId }) => {
      try {
        assertBroadcastId(broadcastId);
        assertChannelId(channelId);
        assertScope(ctx.getScopes(), [SCOPE_YOUTUBE, SCOPE_FORCE_SSL], "Adding a live chat moderator");

        const broadcast = await fetchBroadcast(broadcastId, ["snippet", "status"]);
        await assertOwnedBy(broadcast.snippet?.channelId, "Broadcast", broadcastId);
        const liveChatId = liveChatIdOf(broadcast);

        const res = await dataApi().liveChatModerators.insert({
          part: ["snippet"],
          requestBody: { snippet: { liveChatId, moderatorDetails: { channelId } } },
        });

        return textResult(res.data);
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  server.tool(
    "youtube_chat_moderator_remove",
    "Remove a live-chat moderator by its moderator ID; the inverse of youtube_chat_moderator_add. " +
      "Get the ID from the `id` in youtube_chat_moderator_add's result. If it is lost, calling youtube_chat_moderator_add again for the same channel is harmless and returns the same ID. " +
      "Per the API, removal applies to all live chats on the channel that owns the chat. " +
      "There is no resource to check ownership against before the call; the API enforces it. " +
      "The delete returns success even if the channel is no longer a moderator, so a success result cannot confirm the removal. " +
      "Requires the youtube or youtube.force-ssl OAuth scope.",
    {
      moderatorId: z.string().describe("The `id` returned by youtube_chat_moderator_add (URL-safe base64), not a channel ID or @handle"),
    },
    async ({ moderatorId }) => {
      try {
        assertModeratorId(moderatorId);
        assertScope(ctx.getScopes(), [SCOPE_YOUTUBE, SCOPE_FORCE_SSL], "Removing a live chat moderator");

        await dataApi().liveChatModerators.delete({ id: moderatorId });
        return textResult({
          moderatorId,
          deleteAccepted: true,
          note: "The API accepted the delete. It also accepts a delete for a channel that is no longer a moderator, so this does not confirm the removal.",
        });
      } catch (e) {
        return errorResult(e);
      }
    }
  );

  // Upload tools. These send their requests with fetch (see http.ts) so that
  // each one is bounded by the call's budget and stops on cancel. Every
  // result and error from them passes through redaction of the access token
  // and every upload session URI known to this server.
  const fetchFn = ctx.fetch ?? defaultFetch;
  const clock = ctx.clock ?? (() => performance.now());
  const sleep = ctx.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = ctx.now ?? (() => new Date());
  const readAt = ctx.readAt ?? defaultReadAt;
  const secrets = new Set<string>();
  let uploader: VideoUploader | undefined;

  function getUploader(): VideoUploader {
    if (!ctx.uploadDir) {
      throw new Error("This server has no upload record directory configured, so it cannot track uploads. Nothing was sent.");
    }
    uploader ??= new VideoUploader({ fetch: fetchFn, getToken, store: new UploadStore(ctx.uploadDir, now), clock, sleep, now, readAt, secrets });
    return uploader;
  }

  async function getToken(): Promise<string> {
    const res = await ctx.getAuth().getAccessToken();
    if (!res.token) throw new Error("The credentials did not yield an access token.");
    return res.token;
  }

  // Every token and session URI this server has seen; the uploader adds each
  // session URI it reads from a record.
  function knownSecrets(): string[] {
    return [...secrets];
  }

  function safeResult(data: unknown): { content: Array<{ type: "text"; text: string }> } {
    const text = typeof data === "string" ? data : JSON.stringify(data, null, 2);
    return { content: [{ type: "text" as const, text: redact(text, knownSecrets()) }] };
  }

  function safeError(e: unknown): { content: Array<{ type: "text"; text: string }> } {
    return safeResult({ error: e instanceof Error ? e.message : String(e) });
  }

  // The upload tools refuse any argument they do not define, so a misspelled
  // one (privacy, publish_at) is never dropped while the upload goes ahead.
  // The SDK validates arguments against this schema before the handler runs;
  // a plain shape of fields would instead strip unknown keys.
  function strictArgs<T extends z.ZodRawShape>(shape: T) {
    const accepted = Object.keys(shape).join(", ");
    return z.strictObject(shape, {
      error: (issue) =>
        issue.code === "unrecognized_keys"
          ? `Unknown argument(s): ${issue.keys.join(", ")}. This tool accepts only: ${accepted}. Nothing was sent.`
          : undefined,
    });
  }

  const VIDEO_UPLOAD_SCOPES = [SCOPE_YOUTUBE, SCOPE_FORCE_SSL, SCOPE_YOUTUBE_PARTNER, SCOPE_YOUTUBE_UPLOAD];
  const CAPTION_SCOPES = [SCOPE_FORCE_SSL, SCOPE_YOUTUBE_PARTNER];
  const PLAYLIST_SCOPES = [SCOPE_YOUTUBE, SCOPE_FORCE_SSL, SCOPE_YOUTUBE_PARTNER];

  const BUDGET_NOTE =
    `Each call finishes within about ${UPLOAD_BUDGET_MS / 1000} s, before an MCP client's usual 60 s timeout, and stops sending when the call is canceled. `;
  const RESULT_NOTE =
    "Every result says videoCreated: true, false, or \"unknown\" (the last bytes went out but Google's answer was not read; youtube_video_upload_continue resolves it). ";
  const STRICT_NOTE = "Arguments other than those listed are refused before anything is sent. ";
  const DRY_RUN_NOTE = "dry_run: true runs every check, then returns the requests that would be sent without sending any. ";

  server.registerTool(
    "youtube_video_upload",
    {
      description:
        "Upload a local video file to the authorized channel (videos.insert, resumable upload). " +
        BUDGET_NOTE +
        `The file is sent in chunks (${DEFAULT_CHUNK_MIB} MiB by default); what does not fit in one call is left for youtube_video_upload_continue, which carries on from the byte Google holds. ` +
        "Progress, including the upload's session address, is recorded in one file per upload in a directory beside the credentials (mode 0600) and is never returned. " +
        RESULT_NOTE +
        "Uploads are identified by the file's content (size and a hash of its first and last MiB), never by its path: content that already has an upload in progress is refused (continue or abandon it instead), as is content already uploaded unless upload_again is true, wherever the file now is; new content at a path used before uploads normally. " +
        "When the upload completes, the result reports what YouTube stored (videoId, privacyStatus, uploadStatus, publishAt) and says plainly if the stored privacy or publish time differs from what was asked. " +
        `Rejects, before sending: a relative path; a missing, unreadable, empty or over-256-GiB file; a title that is empty, over 100 characters or contains < or >; a description over 5000 characters or with < or >; tags over ${MAX_TAGS_LENGTH} characters as YouTube counts them; a non-numeric categoryId; publishAt that is not an ISO 8601 date-time with timezone, is less than ${PUBLISH_AT_MIN_LEAD_MS / 60_000} minutes away, or is given without privacyStatus private. ` +
        "privacyStatus and selfDeclaredMadeForKids are required (YouTube would otherwise default to public). videos.insert costs 1 unit of a separate upload quota (100 uploads a day by default). " +
        STRICT_NOTE +
        DRY_RUN_NOTE +
        "Requires a write-capable OAuth scope (youtube, youtube.force-ssl, youtubepartner, or youtube.upload).",
      inputSchema: strictArgs({
        filePath: z.string().describe("Absolute path to the local video file"),
        title: z.string().describe("Title, 1-100 characters, no < or >"),
        description: z.string().optional().describe("Description, up to 5000 characters, no < or >"),
        tags: z.array(z.string()).optional().describe(`Tags, one per item; ${MAX_TAGS_LENGTH} characters in total as YouTube counts them`),
        categoryId: z.string().optional().describe('Numeric YouTube video category ID, e.g. "22"; YouTube picks a default if omitted'),
        privacyStatus: z.enum(PRIVACY_STATUSES).describe("public, unlisted, or private (private when publishAt is set)"),
        publishAt: z
          .string()
          .optional()
          .describe("Scheduled public release, ISO 8601 with timezone; needs privacyStatus private; at least 10 minutes ahead"),
        selfDeclaredMadeForKids: z.boolean().describe("Whether the channel declares the video made for kids"),
        notifySubscribers: z.boolean().optional().describe("Notify subscribers of the new video (YouTube's default is true)"),
        chunkSizeMiB: z
          .number()
          .optional()
          .describe(`Chunk size in MiB, a whole number 1-${MAX_CHUNK_MIB} (default ${DEFAULT_CHUNK_MIB}); smaller suits a slow connection`),
        upload_again: z.boolean().optional().describe("Create another video from a file this server already uploaded (default false)"),
        dry_run: z.boolean().optional().describe("Check everything and show the requests without sending any (default false)"),
      }),
    },
    async (args, extra) => {
      const budget = new UploadBudget(clock);
      try {
        const { filePath, upload_again, dry_run, ...rest } = args;
        const input = { filePath, ...rest };
        const { publishAt } = validateVideoUpload(input, now().getTime());
        const uploader = getUploader();
        const file = await inspectVideoFile(filePath, budget, extra.signal, readAt);
        assertScope(ctx.getScopes(), VIDEO_UPLOAD_SCOPES, "Uploading a video");

        if (dry_run === true) {
          await uploader.checkCanStart(file, upload_again === true, budget, extra.signal);
          const req = buildSessionStart(input, file, publishAt);
          const chunkBytes = chunkBytesFor(input);
          return safeResult({
            dry_run: true,
            nothing_sent: true,
            file: { path: filePath, sizeBytes: file.sizeBytes, contentType: file.mimeType },
            requests: [
              {
                step: "start a resumable upload session",
                method: "POST",
                url: req.url,
                headers: { ...req.headers, Authorization: "Bearer <OAuth access token, not shown>" },
                body: req.body,
              },
              {
                step: `send the file in ${Math.ceil(file.sizeBytes / chunkBytes)} chunk(s) of up to ${chunkBytes} bytes, as many per call as fit in about ${UPLOAD_BUDGET_MS / 1000} s`,
                method: "PUT",
                url: "<session address returned by Google; kept in the upload record, never shown>",
                headers: { "Content-Type": file.mimeType, "Content-Range": `bytes <first>-<last>/${file.sizeBytes}` },
              },
            ],
          });
        }
        return safeResult(await uploader.start(input, file, publishAt, upload_again === true, extra.signal, budget));
      } catch (e) {
        return safeError(e);
      }
    }
  );

  server.registerTool(
    "youtube_video_upload_continue",
    {
      description:
        "Carry on, or find out the outcome of, an upload that youtube_video_upload started for this file. " +
        "It sends the rest from the byte Google last confirmed while the call's time allows. When the answer to the last request was not read (a timeout, a dropped connection, a cancel), it first asks Google how many bytes it holds and carries on from there. " +
        "If the upload had in fact completed (for example the last response was lost), it reports the video without sending anything. " +
        BUDGET_NOTE +
        RESULT_NOTE +
        "The upload is found by the content of the file now at filePath, never by the path, so the file must still be readable there; a different file at that path is not matched. " +
        "Refuses a file whose modification time changed since the upload began, unless its last bytes were already sent (then it only asks Google). Sends no chunk that could still be in flight at a requested publishAt, since finishing after it would publish at once. " +
        "Refused while another server process that is still running owns the upload; once that process has exited, this one takes the upload over. " +
        STRICT_NOTE +
        "dry_run: true runs the same checks, reports what this server has recorded and what the real call would do, and sends nothing. " +
        "Requires the same scopes as youtube_video_upload.",
      inputSchema: strictArgs({
        filePath: z.string().describe("Absolute path of the file given to youtube_video_upload"),
        dry_run: z.boolean().optional().describe("Report the recorded state without sending anything (default false)"),
      }),
    },
    async ({ filePath, dry_run }, extra) => {
      const budget = new UploadBudget(clock);
      try {
        assertScope(ctx.getScopes(), VIDEO_UPLOAD_SCOPES, "Continuing a video upload");
        const uploader = getUploader();
        if (dry_run === true) return safeResult(await uploader.dryContinue(filePath, budget, extra.signal));
        return safeResult(await uploader.continueUpload(filePath, extra.signal, budget));
      } catch (e) {
        return safeError(e);
      }
    }
  );

  server.registerTool(
    "youtube_video_upload_abandon",
    {
      description:
        "Drop an unfinished upload of this file so it is never sent to again, allowing a fresh youtube_video_upload. " +
        "If the last bytes were ever sent, it first asks Google whether the upload completed; if it did, it reports the video and abandons nothing, and if Google cannot be reached it refuses. " +
        "The upload is found by the content of the file now at filePath (a moved file is found; a deleted or rewritten one is not). " +
        "The session is left to expire at Google. " +
        STRICT_NOTE +
        "Requires the same scopes as youtube_video_upload.",
      inputSchema: strictArgs({
        filePath: z.string().describe("Absolute path of the file given to youtube_video_upload"),
      }),
    },
    async ({ filePath }, extra) => {
      const budget = new UploadBudget(clock);
      try {
        assertScope(ctx.getScopes(), VIDEO_UPLOAD_SCOPES, "Abandoning a video upload");
        const uploader = getUploader();
        return safeResult(await uploader.abandon(filePath, extra.signal, budget));
      } catch (e) {
        return safeError(e);
      }
    }
  );

  const LIST_TIMEOUT_MS = 10_000;
  const INSERT_TIMEOUT_MS = 25_000;

  // An insert whose answer never arrived may or may not have taken effect.
  function insertOutcomeUnknown(what: string, e: NoResponseError): Error {
    return new Error(
      `The ${what} request was sent but ${e.message}, so it may or may not have taken effect. ` +
        "Calling again is safe: the call checks for an existing one first and reports it instead of adding another."
    );
  }

  // An insert Google accepted whose response body was lost.
  function insertAcceptedUnread(what: string, status: number, e: unknown, ids: Record<string, string>): Record<string, unknown> {
    return {
      inserted: true,
      ...ids,
      note:
        `Google accepted the insert (HTTP ${status}), but its response could not be read (${e instanceof Error ? e.message : String(e)}), so the new ${what}'s details are unknown. ` +
        "Calling again is safe: the call finds the existing one and reports it instead of adding another.",
    };
  }

  server.registerTool(
    "youtube_captions_upload",
    {
      description:
        "Upload a local caption file as a captions track on a video (captions.insert). " +
        "The file must be SubRip (.srt) or WebVTT with timed cues, valid UTF-8, at most 20 MiB; the format is read from the content. " +
        `language is a BCP-47 tag (en, en-US); name is the track name shown to viewers, at most ${MAX_CAPTION_NAME_BYTES} bytes of UTF-8 (may be empty). ` +
        "Before inserting, it lists the video's tracks and refuses if one with the same language and name already exists, so calling again after an unclear outcome never adds a duplicate. " +
        "Costs 400 quota units for the insert plus 50 for the check. " +
        BUDGET_NOTE +
        STRICT_NOTE +
        DRY_RUN_NOTE +
        "Requires the youtube.force-ssl or youtubepartner OAuth scope.",
      inputSchema: strictArgs({
        videoId: z.string().describe("Target video ID"),
        filePath: z.string().describe("Absolute path to a local .srt or .vtt file"),
        language: z.string().describe('BCP-47 language tag, e.g. "en"'),
        name: z.string().describe("Track name, at most 150 bytes of UTF-8; may be empty"),
        isDraft: z.boolean().optional().describe("Upload as a draft, not shown to viewers (default false)"),
        dry_run: z.boolean().optional().describe("Check everything and show the requests without sending any (default false)"),
      }),
    },
    async ({ videoId, filePath, language, name, isDraft, dry_run }, extra) => {
      const budget = new UploadBudget(clock);
      try {
        assertVideoId("videoId", videoId);
        validateCaptionInput(language, name);
        const file = await loadCaptionFile(filePath, budget, extra.signal);
        assertScope(ctx.getScopes(), CAPTION_SCOPES, "Uploading captions");
        const req = buildCaptionInsert(videoId, language, name, isDraft, file);
        const listUrl = captionsListUrl(videoId);

        if (dry_run === true) {
          return safeResult({
            dry_run: true,
            nothing_sent: true,
            requests: [
              { step: "check for an existing track with this language and name", method: "GET", url: listUrl },
              {
                step: "insert the track",
                method: "POST",
                url: req.url,
                contentType: "multipart/related",
                metadata: req.metadata,
                media: { format: file.format, sizeBytes: file.sizeBytes, contentType: "application/octet-stream" },
              },
            ],
          });
        }

        const token = await tokenWithin(getToken, budget, secrets);
        const auth = { Authorization: `Bearer ${token}` };
        const listTimeout = budget.requestTimeout(LIST_TIMEOUT_MS);
        if (listTimeout === undefined) throw new Error("This call's time ran out before the existing tracks were checked. Nothing was inserted.");
        let listed;
        try {
          listed = await send(fetchFn, listUrl, { method: "GET", headers: auth }, listTimeout, extra.signal);
        } catch (e) {
          throw new Error(`Checking the video's existing tracks failed (${e instanceof Error ? e.message : e}). Nothing was inserted.`);
        }
        if (listed.status !== 200) throw await apiError(listed, "Listing the video's caption tracks (nothing was inserted)");
        const items: any[] = (await readJson(listed))?.items ?? [];
        // BCP-47 tags are case-insensitive, and YouTube may store a tag in a
        // different case from the one given.
        const wanted = language.toLowerCase();
        const same = items.find(
          (t) =>
            typeof t?.snippet?.language === "string" &&
            t.snippet.language.toLowerCase() === wanted &&
            (t?.snippet?.name ?? "") === name &&
            t?.snippet?.trackKind !== "asr"
        );
        if (same) {
          return safeResult({
            inserted: false,
            alreadyExists: true,
            captionId: same.id,
            videoId,
            language,
            name,
            note: "A track with this language and name already exists on the video, so nothing was inserted. Change the name to add another, or delete the old track in YouTube Studio first.",
          });
        }

        if (extra.signal.aborted) throw new Error("The call was canceled before the track was inserted. Nothing was inserted.");
        const insertTimeout = budget.requestTimeout(INSERT_TIMEOUT_MS);
        if (insertTimeout === undefined) throw new Error("This call's time ran out before the track was inserted. Nothing was inserted.");
        let res;
        try {
          res = await send(
            fetchFn,
            req.url,
            { method: "POST", headers: { ...auth, "Content-Type": req.contentType }, body: req.body },
            insertTimeout,
            extra.signal
          );
        } catch (e) {
          if (e instanceof NoResponseError) throw insertOutcomeUnknown("captions.insert", e);
          throw e;
        }
        if (res.status !== 200 && res.status !== 201) throw await apiError(res, "Inserting the caption track");
        let body: any;
        try {
          body = await readJson(res);
        } catch (e) {
          return safeResult(insertAcceptedUnread("caption track", res.status, e, { videoId, language, name }));
        }
        return safeResult({
          inserted: true,
          captionId: body?.id,
          videoId: body?.snippet?.videoId ?? videoId,
          language: body?.snippet?.language,
          name: body?.snippet?.name,
          isDraft: body?.snippet?.isDraft,
          trackKind: body?.snippet?.trackKind,
          status: body?.snippet?.status,
          format: file.format,
          uploadedBytes: file.sizeBytes,
        });
      } catch (e) {
        return safeError(e);
      }
    }
  );

  // Playlist items this server added, by playlist and video. YouTube's
  // playlist listing can lag behind an insert by a few seconds, so a retry
  // soon after an add may not see it there; this memory covers that window.
  // An add whose answer was lost may or may not have landed; it is held
  // only long enough to cover the listing's lag, after which the listing
  // alone decides, so an add that never landed is not blocked for long.
  const RECENT_ADD_WINDOW_MS = 10 * 60_000;
  const UNCONFIRMED_ADD_WINDOW_MS = 2 * 60_000;
  const recentPlaylistAdds = new Map<string, { playlistItemId?: string; position?: number; at: number; unconfirmed?: boolean }>();
  const playlistAddKey = (playlistId: string, videoId: string) => `${playlistId} ${videoId}`;

  server.registerTool(
    "youtube_playlist_add",
    {
      description:
        "Add a video to a playlist (playlistItems.insert). " +
        "Before inserting, it checks whether the video is already in the playlist and, if so, reports the existing item instead of adding a duplicate, so calling again after an unclear outcome is safe. " +
        "YouTube's playlist listing can take a few seconds to show a new item, so this server also remembers the items it added in the last 10 minutes and reports one of those as already there even when the listing does not show it yet; an add whose answer was lost is held for 2 minutes, during which a retry inserts nothing. " +
        "position (0-based) applies only to playlists sorted manually; the result reports the position YouTube stored and says if it differs. " +
        "Costs 50 quota units for the insert plus 1 for the check. " +
        BUDGET_NOTE +
        STRICT_NOTE +
        DRY_RUN_NOTE +
        "Requires a write-capable OAuth scope (youtube, youtube.force-ssl, or youtubepartner).",
      inputSchema: strictArgs({
        videoId: z.string().describe("Video ID to add"),
        playlistId: z.string().describe("Target playlist ID"),
        position: z.number().int().min(0).optional().describe("0-based position in a manually sorted playlist"),
        dry_run: z.boolean().optional().describe("Check everything and show the requests without sending any (default false)"),
      }),
    },
    async ({ videoId, playlistId, position, dry_run }, extra) => {
      const budget = new UploadBudget(clock);
      try {
        assertVideoId("videoId", videoId);
        assertPlaylistId(playlistId);
        assertScope(ctx.getScopes(), PLAYLIST_SCOPES, "Adding to a playlist");
        const listUrl = playlistItemsListUrl(playlistId, videoId);
        const req = playlistItemInsert(playlistId, videoId, position);

        if (dry_run === true) {
          return safeResult({
            dry_run: true,
            nothing_sent: true,
            requests: [
              { step: "check whether the video is already in the playlist", method: "GET", url: listUrl },
              { step: "insert the playlist item", method: "POST", url: req.url, body: req.body },
            ],
          });
        }

        const token = await tokenWithin(getToken, budget, secrets);
        const auth = { Authorization: `Bearer ${token}` };
        const listTimeout = budget.requestTimeout(LIST_TIMEOUT_MS);
        if (listTimeout === undefined) throw new Error("This call's time ran out before the playlist was checked. Nothing was inserted.");
        let listed;
        try {
          listed = await send(fetchFn, listUrl, { method: "GET", headers: auth }, listTimeout, extra.signal);
        } catch (e) {
          throw new Error(`Checking the playlist failed (${e instanceof Error ? e.message : e}). Nothing was inserted.`);
        }
        if (listed.status !== 200) throw await apiError(listed, "Checking the playlist (nothing was inserted)");
        const existing = ((await readJson(listed))?.items ?? [])[0];
        const key = playlistAddKey(playlistId, videoId);
        const recent = recentPlaylistAdds.get(key);
        const window = recent?.unconfirmed ? UNCONFIRMED_ADD_WINDOW_MS : RECENT_ADD_WINDOW_MS;
        if (recent && now().getTime() - recent.at >= window) recentPlaylistAdds.delete(key);
        if (!existing && recent?.unconfirmed && now().getTime() - recent.at < window) {
          return safeResult({
            inserted: false,
            mayAlreadyBeInPlaylist: true,
            videoId,
            playlistId,
            note: `This server sent an add of this video to this playlist ${Math.round((now().getTime() - recent.at) / 1000)} s ago but its answer was lost, and YouTube's listing, which can lag an insert by seconds, does not show it yet. Nothing was inserted. Call again after ${UNCONFIRMED_ADD_WINDOW_MS / 60_000} minutes: if the listing still does not show the video then, the add is made.`,
          });
        }
        if (!existing && recent && now().getTime() - recent.at < window) {
          return safeResult({
            inserted: false,
            alreadyInPlaylist: true,
            playlistItemId: recent.playlistItemId,
            videoId,
            playlistId,
            position: recent.position,
            note: `This server added the video to this playlist ${Math.round((now().getTime() - recent.at) / 1000)} s ago, and YouTube's listing does not show it yet, so nothing was inserted. If the item was removed since, add it again after ${RECENT_ADD_WINDOW_MS / 60_000} minutes.`,
          });
        }
        if (existing) {
          return safeResult({
            inserted: false,
            alreadyInPlaylist: true,
            playlistItemId: existing.id,
            videoId,
            playlistId,
            position: existing.snippet?.position,
            note: "The video is already in this playlist, so nothing was inserted.",
          });
        }

        if (extra.signal.aborted) throw new Error("The call was canceled before the item was inserted. Nothing was inserted.");
        const insertTimeout = budget.requestTimeout(INSERT_TIMEOUT_MS);
        if (insertTimeout === undefined) throw new Error("This call's time ran out before the item was inserted. Nothing was inserted.");
        let res;
        try {
          res = await send(
            fetchFn,
            req.url,
            { method: "POST", headers: { ...auth, "Content-Type": "application/json; charset=UTF-8" }, body: JSON.stringify(req.body) },
            insertTimeout,
            extra.signal
          );
        } catch (e) {
          if (e instanceof NoResponseError) {
            recentPlaylistAdds.set(playlistAddKey(playlistId, videoId), { at: now().getTime(), unconfirmed: true });
            throw insertOutcomeUnknown("playlistItems.insert", e);
          }
          throw e;
        }
        if (res.status !== 200 && res.status !== 201) throw await apiError(res, "Adding the video to the playlist");
        let body: any;
        try {
          body = await readJson(res);
        } catch (e) {
          recentPlaylistAdds.set(playlistAddKey(playlistId, videoId), { at: now().getTime() });
          return safeResult(insertAcceptedUnread("playlist item", res.status, e, { videoId, playlistId }));
        }
        const storedPosition = body?.snippet?.position;
        recentPlaylistAdds.set(playlistAddKey(playlistId, videoId), { playlistItemId: body?.id, position: storedPosition, at: now().getTime() });
        return safeResult({
          inserted: true,
          playlistItemId: body?.id,
          videoId,
          playlistId,
          position: storedPosition,
          ...(position !== undefined && storedPosition !== position
            ? { positionDiffers: `YouTube stored position ${storedPosition}, not ${position} as requested (position applies only to manually sorted playlists).` }
            : {}),
        });
      } catch (e) {
        return safeError(e);
      }
    }
  );


  return server;
}
