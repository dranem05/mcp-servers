import type { youtube_v3 } from "googleapis";

// Read-side helpers: the channel's uploads list and a video's comments.
// Each takes the googleapis YouTube client (or a fake of the same shape in
// tests) so the request parameters and the shaping of results are tested
// without a network.

export type YouTubeReader = {
  channels: Pick<youtube_v3.Resource$Channels, "list">;
  playlistItems: Pick<youtube_v3.Resource$Playlistitems, "list">;
  videos: Pick<youtube_v3.Resource$Videos, "list">;
  commentThreads: Pick<youtube_v3.Resource$Commentthreads, "list">;
  comments: Pick<youtube_v3.Resource$Comments, "list">;
};

export const MAX_UPLOADS_PAGE = 50;
export const MAX_THREADS_PAGE = 100;
// comments.list's largest page, used to fetch a thread's replies beyond
// the few that come inline.
const REPLIES_PAGE = 100;
// A read call stops making requests after this long, before an MCP
// client's usual 60 s timeout, and returns what it has.
export const READ_BUDGET_MS = 40_000;

// What every read request is sent with: the call's cancel signal, a
// timeout no later than the call's deadline, and no automatic retry. A
// retry would start over with a fresh timeout and without the signal once
// it had fired, so it could outlast both the cancel and the deadline; a
// caller whose call failed on a passing error can simply call again.
export interface ReadLimits {
  signal?: AbortSignal;
  // Milliseconds from a monotonic clock.
  clock?: () => number;
  budgetMs?: number;
}

class ReadDeadline {
  private readonly end: number;
  private readonly clock: () => number;
  constructor(private readonly limits: ReadLimits) {
    this.clock = limits.clock ?? (() => performance.now());
    this.end = this.clock() + (limits.budgetMs ?? READ_BUDGET_MS);
  }
  left(): number {
    return this.end - this.clock();
  }
  // Options for one googleapis request, or undefined when no time is left.
  options(): { signal?: AbortSignal; timeout: number; retry: false } | undefined {
    const ms = Math.floor(this.left());
    if (ms <= 0) return undefined;
    return { ...(this.limits.signal ? { signal: this.limits.signal } : {}), timeout: ms, retry: false };
  }
  required(what: string): { signal?: AbortSignal; timeout: number; retry: false } {
    const o = this.options();
    if (!o) throw new Error(`This call's time ran out before ${what}.`);
    return o;
  }
}

export const COMMENT_ORDERS = ["time", "relevance"] as const;
export const MODERATION_STATUSES = ["published", "heldForReview", "likelySpam"] as const;

export function assertPageSize(name: string, value: number | undefined, max: number): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be a whole number from 1 to ${max}, got: ${value}`);
  }
}

export interface UploadsPage {
  channelId: string;
  uploadsPlaylistId: string;
  totalResults?: number;
  videos: Array<Record<string, unknown>>;
  nextPageToken?: string;
}

/**
 * One page of the authorized channel's uploads, newest first, including
 * private, unlisted and scheduled videos (the owner sees them all in the
 * channel's uploads playlist). Each entry joins the playlist item with the
 * video's own status, so a scheduled video shows privacyStatus private and
 * its publishAt.
 */
export async function listChannelUploads(
  yt: YouTubeReader,
  opts: { maxResults?: number; pageToken?: string },
  limits: ReadLimits = {}
): Promise<UploadsPage> {
  assertPageSize("maxResults", opts.maxResults, MAX_UPLOADS_PAGE);
  const deadline = new ReadDeadline(limits);
  const ch = await yt.channels.list({ mine: true, part: ["id", "contentDetails"] }, deadline.required("looking up the channel"));
  const channel = ch.data.items?.[0];
  const uploadsPlaylistId = channel?.contentDetails?.relatedPlaylists?.uploads;
  if (!channel?.id || !uploadsPlaylistId) {
    throw new Error("channels.list(mine) returned no channel with an uploads playlist for this credential.");
  }

  const page = await yt.playlistItems.list({
    playlistId: uploadsPlaylistId,
    part: ["snippet", "contentDetails"],
    maxResults: opts.maxResults ?? 25,
    ...(opts.pageToken ? { pageToken: opts.pageToken } : {}),
  }, deadline.required("listing the uploads"));
  const items = page.data.items ?? [];
  const ids = items.map((it) => it.contentDetails?.videoId).filter((id): id is string => typeof id === "string");

  const byId = new Map<string, youtube_v3.Schema$Video>();
  if (ids.length) {
    // id already bounds the result; videos.list does not support
    // maxResults together with id.
    const vids = await yt.videos.list({ id: ids, part: ["snippet", "status", "contentDetails"] }, deadline.required("reading the videos' status"));
    for (const v of vids.data.items ?? []) if (v.id) byId.set(v.id, v);
  }

  const videos = items.map((it) => {
    const videoId = it.contentDetails?.videoId ?? undefined;
    const v = videoId ? byId.get(videoId) : undefined;
    if (!v) {
      return {
        videoId,
        title: it.snippet?.title,
        note: "videos.list did not return this video (it may have been deleted or be unavailable).",
      };
    }
    return {
      videoId,
      title: v.snippet?.title,
      privacyStatus: v.status?.privacyStatus,
      publishAt: v.status?.publishAt ?? undefined,
      publishedAt: v.snippet?.publishedAt,
      uploadStatus: v.status?.uploadStatus,
      duration: v.contentDetails?.duration,
      liveBroadcastContent: v.snippet?.liveBroadcastContent,
    };
  });

  return {
    channelId: channel.id,
    uploadsPlaylistId,
    totalResults: page.data.pageInfo?.totalResults ?? undefined,
    videos,
    ...(page.data.nextPageToken ? { nextPageToken: page.data.nextPageToken } : {}),
  };
}

function summarizeComment(c: youtube_v3.Schema$Comment | undefined): Record<string, unknown> {
  const s = c?.snippet ?? {};
  return {
    commentId: c?.id,
    author: s.authorDisplayName,
    authorChannelId: s.authorChannelId?.value,
    text: s.textOriginal ?? s.textDisplay,
    publishedAt: s.publishedAt,
    ...(s.updatedAt && s.updatedAt !== s.publishedAt ? { updatedAt: s.updatedAt } : {}),
    likeCount: s.likeCount,
    ...(s.moderationStatus ? { moderationStatus: s.moderationStatus } : {}),
  };
}

export interface CommentsPage {
  videoId: string;
  threads: Array<Record<string, unknown>>;
  nextPageToken?: string;
  warnings?: string[];
}

/**
 * One page of a video's top-level comments, each with all its replies.
 * commentThreads.list returns only a few replies inline; when a thread
 * has more, they are fetched with comments.list, every page of them. If
 * the call's time runs out or it is canceled while fetching replies, the
 * threads fetched so far are returned and the others carry
 * repliesComplete: false with only their inline replies. Text is
 * requested as plain text. byChannelOwner marks comments written by the
 * video's channel.
 */
export async function listVideoComments(
  yt: YouTubeReader,
  opts: {
    videoId: string;
    maxResults?: number;
    pageToken?: string;
    order?: (typeof COMMENT_ORDERS)[number];
    moderationStatus?: (typeof MODERATION_STATUSES)[number];
  },
  limits: ReadLimits = {}
): Promise<CommentsPage> {
  assertPageSize("maxResults", opts.maxResults, MAX_THREADS_PAGE);
  const deadline = new ReadDeadline(limits);
  const res = await yt.commentThreads.list({
    videoId: opts.videoId,
    part: ["snippet", "replies"],
    maxResults: opts.maxResults ?? 20,
    textFormat: "plainText",
    order: opts.order ?? "time",
    ...(opts.moderationStatus ? { moderationStatus: opts.moderationStatus } : {}),
    ...(opts.pageToken ? { pageToken: opts.pageToken } : {}),
  }, deadline.required("listing the comments"));

  let stoppedEarly = false;
  const warnings: string[] = [];
  const threads: Array<Record<string, unknown>> = [];
  for (const t of res.data.items ?? []) {
    const ownerChannelId = t.snippet?.channelId;
    const top = t.snippet?.topLevelComment;
    const total = t.snippet?.totalReplyCount ?? 0;
    let replies: youtube_v3.Schema$Comment[] = t.replies?.comments ?? [];
    let complete = total <= replies.length;
    if (!complete && top?.id && !stoppedEarly) {
      const all: youtube_v3.Schema$Comment[] = [];
      let pageToken: string | undefined;
      try {
        for (;;) {
          const o = deadline.options();
          if (!o || limits.signal?.aborted) throw new Error("stopped");
          const r = await yt.comments.list(
            { parentId: top.id, part: ["snippet"], maxResults: REPLIES_PAGE, textFormat: "plainText", ...(pageToken ? { pageToken } : {}) },
            o
          );
          all.push(...(r.data.items ?? []));
          pageToken = r.data.nextPageToken ?? undefined;
          if (!pageToken) break;
        }
        replies = all;
        complete = true;
      } catch (e) {
        // A request's own timeout ends it with a few milliseconds of the
        // budget possibly left, so allow a small margin.
        if (!(deadline.left() < 250 || limits.signal?.aborted)) throw e;
        stoppedEarly = true;
      }
    }
    // Neither the inline replies nor comments.list has a documented order;
    // sort by publish time so a conversation reads in order.
    const sorted = [...replies].sort((a, b) => (a.snippet?.publishedAt ?? "").localeCompare(b.snippet?.publishedAt ?? ""));
    const mark = (c: youtube_v3.Schema$Comment) => ({
      ...summarizeComment(c),
      byChannelOwner: !!ownerChannelId && c.snippet?.authorChannelId?.value === ownerChannelId,
    });
    threads.push({
      threadId: t.id,
      ...(top ? mark(top) : {}),
      totalReplyCount: total,
      ...(complete ? {} : { repliesComplete: false }),
      replies: sorted.map(mark),
    });
  }
  if (stoppedEarly) {
    warnings.push(
      "The call's time ran out or it was canceled while fetching replies; threads marked repliesComplete: false show only the replies YouTube sent inline. Call again with a smaller maxResults to fetch them."
    );
  }

  return {
    videoId: opts.videoId,
    threads,
    ...(res.data.nextPageToken ? { nextPageToken: res.data.nextPageToken } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
