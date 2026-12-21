import { test } from "node:test";
import assert from "node:assert/strict";
import { listChannelUploads, listVideoComments, YouTubeReader } from "./video-read.js";

// A fake of the googleapis client: each list method records its params and
// answers from a canned table. Made-up ids and text throughout.
function fakeReader(answers: Partial<Record<keyof YouTubeReader, (p: any) => any>>) {
  const calls: Array<{ api: string; params: any }> = [];
  const make = (api: keyof YouTubeReader) => ({
    list: async (params: any) => {
      calls.push({ api, params });
      const fn = answers[api];
      if (!fn) throw new Error(`unexpected call to ${api}.list`);
      return { data: fn(params) };
    },
  });
  const yt = {
    channels: make("channels"),
    playlistItems: make("playlistItems"),
    videos: make("videos"),
    commentThreads: make("commentThreads"),
    comments: make("comments"),
  } as unknown as YouTubeReader;
  return { yt, calls };
}

const CH = "UCaaaaaaaaaaaaaaaaaaaaaa";
const UP = "UUaaaaaaaaaaaaaaaaaaaaaa";

test("uploads: lists the uploads playlist and joins each item with the video's own status", async () => {
  const { yt, calls } = fakeReader({
    channels: () => ({ items: [{ id: CH, contentDetails: { relatedPlaylists: { uploads: UP } } }] }),
    playlistItems: () => ({
      items: [
        { contentDetails: { videoId: "SCHEDULED01" }, snippet: { title: "item title" } },
        { contentDetails: { videoId: "PUBLICVID01" }, snippet: { title: "public" } },
        { contentDetails: { videoId: "DELETEDVID1" }, snippet: { title: "Deleted video" } },
      ],
      nextPageToken: "NEXT",
      pageInfo: { totalResults: 30 },
    }),
    videos: () => ({
      items: [
        {
          id: "PUBLICVID01",
          snippet: { title: "public", publishedAt: "2026-01-01T00:00:00Z", liveBroadcastContent: "none" },
          status: { privacyStatus: "public", uploadStatus: "processed" },
          contentDetails: { duration: "PT59S" },
        },
        {
          id: "SCHEDULED01",
          snippet: { title: "scheduled", publishedAt: "2026-01-02T00:00:00Z" },
          status: { privacyStatus: "private", publishAt: "2026-02-01T17:00:00Z", uploadStatus: "processed" },
          contentDetails: { duration: "PT45S" },
        },
      ],
    }),
  });
  const page = await listChannelUploads(yt, { maxResults: 3, pageToken: "PREV" });

  assert.deepEqual(calls.map((c) => c.api), ["channels", "playlistItems", "videos"]);
  assert.equal(calls[0].params.mine, true);
  assert.equal(calls[1].params.playlistId, UP);
  assert.equal(calls[1].params.maxResults, 3);
  assert.equal(calls[1].params.pageToken, "PREV");
  assert.deepEqual(calls[2].params.id, ["SCHEDULED01", "PUBLICVID01", "DELETEDVID1"]);

  assert.equal(page.channelId, CH);
  assert.equal(page.nextPageToken, "NEXT");
  assert.equal(page.totalResults, 30);
  // Playlist order is kept, not videos.list order.
  assert.deepEqual(page.videos.map((v) => v.videoId), ["SCHEDULED01", "PUBLICVID01", "DELETEDVID1"]);
  assert.equal(page.videos[0].privacyStatus, "private");
  assert.equal(page.videos[0].publishAt, "2026-02-01T17:00:00Z");
  assert.equal(page.videos[0].title, "scheduled");
  assert.equal(page.videos[1].publishAt, undefined);
  assert.match(String(page.videos[2].note), /did not return/);
});

test("uploads: an empty page makes no videos.list call; a bad page size is refused before any call", async () => {
  const { yt, calls } = fakeReader({
    channels: () => ({ items: [{ id: CH, contentDetails: { relatedPlaylists: { uploads: UP } } }] }),
    playlistItems: () => ({ items: [] }),
  });
  const page = await listChannelUploads(yt, {});
  assert.deepEqual(page.videos, []);
  assert.deepEqual(calls.map((c) => c.api), ["channels", "playlistItems"]);
  assert.equal(calls[1].params.pageToken, undefined);

  const none = fakeReader({});
  for (const bad of [0, 51, 2.5]) {
    await assert.rejects(listChannelUploads(none.yt, { maxResults: bad }), /1 to 50/);
  }
  assert.equal(none.calls.length, 0);
});

test("uploads: a credential with no channel is refused with a clear error", async () => {
  const { yt } = fakeReader({ channels: () => ({ items: [] }) });
  await assert.rejects(listChannelUploads(yt, {}), /no channel/);
});

test("comments: returns author and text for threads and replies, fetching replies beyond the inline ones", async () => {
  const comment = (id: string, author: string, authorCh: string, text: string, at: string, extra: any = {}) => ({
    id,
    snippet: { authorDisplayName: author, authorChannelId: { value: authorCh }, textDisplay: `<b>${text}</b>`, textOriginal: text, publishedAt: at, updatedAt: at, likeCount: 1, ...extra },
  });
  const { yt, calls } = fakeReader({
    commentThreads: () => ({
      items: [
        {
          id: "T1",
          snippet: { channelId: CH, totalReplyCount: 3, topLevelComment: comment("C1", "@owner", CH, "first comment", "2026-01-01T12:01:00Z") },
          replies: { comments: [comment("R2", "@viewer", "UCviewer", "second reply", "2026-01-01T13:00:00Z")] },
        },
        {
          id: "T2",
          snippet: { channelId: CH, totalReplyCount: 1, topLevelComment: comment("C2", "@viewer", "UCviewer", "question?", "2026-01-01T12:30:00Z", { updatedAt: "2026-01-01T12:40:00Z" }) },
          replies: { comments: [comment("R3", "@owner", CH, "answer", "2026-01-01T12:50:00Z")] },
        },
      ],
      nextPageToken: "MORE",
    }),
    comments: () => ({
      items: [
        comment("R2", "@viewer", "UCviewer", "second reply", "2026-01-01T13:00:00Z"),
        comment("R1", "@owner", CH, "first reply", "2026-01-01T12:10:00Z"),
        comment("R4", "@viewer", "UCviewer", "third reply", "2026-01-01T14:00:00Z"),
      ],
    }),
  });
  const page = await listVideoComments(yt, { videoId: "AAAAAAAAAA1", maxResults: 5, moderationStatus: "heldForReview" });

  assert.deepEqual(calls.map((c) => c.api), ["commentThreads", "comments"]);
  assert.equal(calls[0].params.videoId, "AAAAAAAAAA1");
  assert.equal(calls[0].params.textFormat, "plainText");
  assert.equal(calls[0].params.moderationStatus, "heldForReview");
  assert.equal(calls[0].params.order, "time");
  assert.equal(calls[1].params.parentId, "C1");

  assert.equal(page.nextPageToken, "MORE");
  const [t1, t2] = page.threads as any[];
  assert.equal(t1.commentId, "C1");
  assert.equal(t1.author, "@owner");
  assert.equal(t1.text, "first comment");
  assert.equal(t1.byChannelOwner, true);
  assert.equal(t1.updatedAt, undefined);
  assert.deepEqual(t1.replies.map((r: any) => r.text), ["first reply", "second reply", "third reply"]);
  assert.deepEqual(t1.replies.map((r: any) => r.byChannelOwner), [true, false, false]);
  assert.equal(t2.byChannelOwner, false);
  assert.equal(t2.updatedAt, "2026-01-01T12:40:00Z");
  assert.equal(t2.replies[0].text, "answer");
  assert.equal(page.warnings, undefined);
});

test("comments: falls back to display text when the original is not returned, and warns on a truncated reply list", async () => {
  const { yt } = fakeReader({
    commentThreads: () => ({
      items: [
        {
          id: "T1",
          snippet: { channelId: CH, totalReplyCount: 500, topLevelComment: { id: "C1", snippet: { authorDisplayName: "@v", textDisplay: "shown text" } } },
        },
      ],
    }),
    comments: () => ({ items: [], nextPageToken: "X" }),
  });
  const page = await listVideoComments(yt, { videoId: "AAAAAAAAAA1" });
  assert.equal((page.threads[0] as any).text, "shown text");
  assert.equal((page.threads[0] as any).byChannelOwner, false);
  assert.match(page.warnings![0], /more than 100 replies/);
});
