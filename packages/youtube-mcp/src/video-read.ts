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
// A thread carries at most a few replies inline; past that, the rest are
// fetched with comments.list, up to this many per thread.
export const MAX_REPLIES_PER_THREAD = 100;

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
  opts: { maxResults?: number; pageToken?: string }
): Promise<UploadsPage> {
  assertPageSize("maxResults", opts.maxResults, MAX_UPLOADS_PAGE);
  const ch = await yt.channels.list({ mine: true, part: ["id", "contentDetails"] });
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
  });
  const items = page.data.items ?? [];
  const ids = items.map((it) => it.contentDetails?.videoId).filter((id): id is string => typeof id === "string");

  const byId = new Map<string, youtube_v3.Schema$Video>();
  if (ids.length) {
    const vids = await yt.videos.list({ id: ids, part: ["snippet", "status", "contentDetails"], maxResults: MAX_UPLOADS_PAGE });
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
 * has more, they are fetched with comments.list (one extra request per
 * such thread). Text is requested as plain text. byChannelOwner marks
 * comments written by the video's channel.
 */
export async function listVideoComments(
  yt: YouTubeReader,
  opts: {
    videoId: string;
    maxResults?: number;
    pageToken?: string;
    order?: (typeof COMMENT_ORDERS)[number];
    moderationStatus?: (typeof MODERATION_STATUSES)[number];
  }
): Promise<CommentsPage> {
  assertPageSize("maxResults", opts.maxResults, MAX_THREADS_PAGE);
  const res = await yt.commentThreads.list({
    videoId: opts.videoId,
    part: ["snippet", "replies"],
    maxResults: opts.maxResults ?? 20,
    textFormat: "plainText",
    order: opts.order ?? "time",
    ...(opts.moderationStatus ? { moderationStatus: opts.moderationStatus } : {}),
    ...(opts.pageToken ? { pageToken: opts.pageToken } : {}),
  });

  const warnings: string[] = [];
  const threads: Array<Record<string, unknown>> = [];
  for (const t of res.data.items ?? []) {
    const ownerChannelId = t.snippet?.channelId;
    const top = t.snippet?.topLevelComment;
    const total = t.snippet?.totalReplyCount ?? 0;
    let replies: youtube_v3.Schema$Comment[] = t.replies?.comments ?? [];
    if (total > replies.length && top?.id) {
      const r = await yt.comments.list({
        parentId: top.id,
        part: ["snippet"],
        maxResults: MAX_REPLIES_PER_THREAD,
        textFormat: "plainText",
      });
      replies = r.data.items ?? replies;
      if (r.data.nextPageToken) {
        warnings.push(`Thread ${t.id} has more than ${MAX_REPLIES_PER_THREAD} replies; only the first ${MAX_REPLIES_PER_THREAD} are shown.`);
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
      replies: sorted.map(mark),
    });
  }

  return {
    videoId: opts.videoId,
    threads,
    ...(res.data.nextPageToken ? { nextPageToken: res.data.nextPageToken } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}
