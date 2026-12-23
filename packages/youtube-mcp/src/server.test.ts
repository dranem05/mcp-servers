import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";

// Exercises the registered tool handlers end to end through an MCP client.
// getAuth() is what every API call path goes through first, so a getAuth
// that throws a sentinel marks "an API call was attempted". A guard that
// works returns its own error with no sentinel; the positive controls show
// that valid input does reach getAuth, so the sentinel check can fail.

const API_SENTINEL = "API_CALL_ATTEMPTED";
const FORCE_SSL = "https://www.googleapis.com/auth/youtube.force-ssl";
const READONLY = "https://www.googleapis.com/auth/youtube.readonly";

const dir = mkdtempSync(join(tmpdir(), "youtube-mcp-server-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const goodJpeg = join(dir, "good.jpg");
writeFileSync(goodJpeg, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0]));
const gif = join(dir, "bad.gif");
writeFileSync(gif, Buffer.from("GIF89a-placeholder"));
const tooBig = join(dir, "big.png");
const big = Buffer.alloc(2 * 1024 * 1024 + 1);
Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(big);
writeFileSync(tooBig, big);

async function connect(scopes: string[]): Promise<Client> {
  const server = createServer({
    getAuth: () => {
      throw new Error(API_SENTINEL);
    },
    getScopes: () => scopes,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

async function callText(client: Client, name: string, args: Record<string, unknown>): Promise<string> {
  const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ type: string; text?: string }> };
  return res.content.map((c) => c.text ?? "").join("\n");
}

const VIDEO = "AAAAAAAAAA1";
const CHANNEL = "UCaaaaaaaaaaaaaaaaaaaaaa";
const MODERATOR = "TGl2ZUNoYXRNb2RlcmF0b3JGaXh0dXJl";

const refusals: Array<{ tool: string; args: Record<string, unknown>; expect: RegExp }> = [
  { tool: "youtube_video_get", args: { videoId: "bad id" }, expect: /11-character/ },
  { tool: "youtube_video_set_publish_time", args: { videoId: "bad id", publishAt: null }, expect: /11-character/ },
  { tool: "youtube_video_set_publish_time", args: { videoId: VIDEO, publishAt: "2031-01-05 17:00" }, expect: /ISO 8601/ },
  { tool: "youtube_video_set_publish_time", args: { videoId: VIDEO, publishAt: "2001-01-05T17:00:00Z" }, expect: /in the past/ },
  { tool: "youtube_video_set_publish_time", args: { videoId: VIDEO, publishAt: new Date(Date.now() + 60_000).toISOString() }, expect: /less than 2 minutes/ },
  { tool: "youtube_comments_list", args: { videoId: "bad id" }, expect: /11-character/ },
  { tool: "youtube_comments_list", args: { videoId: VIDEO, maxResults: 101 }, expect: /1 to 100/ },
  { tool: "youtube_channel_uploads", args: { maxResults: 0 }, expect: /1 to 50/ },
  { tool: "youtube_video_update_metadata", args: { videoId: VIDEO }, expect: /at least one field/ },
  { tool: "youtube_video_update_metadata", args: { videoId: "x", title: "ok" }, expect: /11-character/ },
  { tool: "youtube_video_update_metadata", args: { videoId: VIDEO, title: "x".repeat(101) }, expect: /101 characters/ },
  { tool: "youtube_video_update_metadata", args: { videoId: VIDEO, title: "a < b" }, expect: /'<' or '>'/ },
  { tool: "youtube_video_update_metadata", args: { videoId: VIDEO, title: "" }, expect: /empty/ },
  { tool: "youtube_video_update_metadata", args: { videoId: VIDEO, privacyStatus: "hidden" }, expect: /privacyStatus|invalid/i },
  { tool: "youtube_video_update_metadata", args: { videoId: VIDEO, categoryId: "music" }, expect: /categoryId/ },
  { tool: "youtube_video_update_metadata", args: { videoId: VIDEO, recordingDate: "2026-01-20T09:30" }, expect: /recordingDate/ },
  { tool: "youtube_video_set_thumbnail", args: { videoId: VIDEO, filePath: join(dir, "missing.jpg") }, expect: /not found/ },
  { tool: "youtube_video_set_thumbnail", args: { videoId: VIDEO, filePath: "thumb.jpg" }, expect: /must be absolute/ },
  { tool: "youtube_video_set_thumbnail", args: { videoId: VIDEO, filePath: gif }, expect: /not a JPEG or PNG/ },
  { tool: "youtube_video_set_thumbnail", args: { videoId: VIDEO, filePath: tooBig }, expect: /2097153 bytes/ },
  { tool: "youtube_video_set_thumbnail", args: { videoId: "x", filePath: goodJpeg }, expect: /11-character/ },
  { tool: "youtube_broadcast_update", args: { broadcastId: VIDEO, latencyPreference: "fast" }, expect: /latencyPreference|invalid/i },
  { tool: "youtube_broadcast_update", args: { broadcastId: "x", latencyPreference: "low" }, expect: /broadcastId must be/ },
  { tool: "youtube_chat_moderator_add", args: { broadcastId: VIDEO, channelId: "@somehandle" }, expect: /channelId must be/ },
  { tool: "youtube_chat_moderator_add", args: { broadcastId: "x", channelId: CHANNEL }, expect: /broadcastId must be/ },
  { tool: "youtube_chat_moderator_remove", args: { moderatorId: "" }, expect: /moderatorId must be/ },
  { tool: "youtube_chat_moderator_remove", args: { moderatorId: "@somehandle" }, expect: /moderatorId must be/ },
  { tool: "youtube_chat_moderator_remove", args: { moderatorId: "abc def" }, expect: /moderatorId must be/ },
  { tool: "youtube_chat_moderator_remove", args: { moderatorId: "a/b+c" }, expect: /moderatorId must be/ },
];

for (const { tool, args, expect } of refusals) {
  test(`${tool} refuses ${JSON.stringify(args)} before any API call`, async () => {
    const client = await connect([FORCE_SSL]);
    const text = await callText(client, tool, args);
    assert.match(text, expect);
    assert.ok(!text.includes(API_SENTINEL), `an API call was attempted: ${text}`);
    await client.close();
  });
}

const validCalls: Array<{ tool: string; args: Record<string, unknown> }> = [
  { tool: "youtube_video_get", args: { videoId: VIDEO } },
  { tool: "youtube_channel_uploads", args: { maxResults: 50 } },
  { tool: "youtube_comments_list", args: { videoId: VIDEO, maxResults: 100, moderationStatus: "heldForReview" } },
  { tool: "youtube_video_update_metadata", args: { videoId: VIDEO, title: "A fine title" } },
  { tool: "youtube_video_set_publish_time", args: { videoId: VIDEO, publishAt: "2031-01-05T17:00:00Z" } },
  { tool: "youtube_video_set_publish_time", args: { videoId: VIDEO, publishAt: null } },
  { tool: "youtube_video_set_thumbnail", args: { videoId: VIDEO, filePath: goodJpeg } },
  { tool: "youtube_broadcast_update", args: { broadcastId: VIDEO, latencyPreference: "low" } },
  { tool: "youtube_chat_moderator_add", args: { broadcastId: VIDEO, channelId: CHANNEL } },
  { tool: "youtube_chat_moderator_remove", args: { moderatorId: MODERATOR } },
];

for (const { tool, args } of validCalls) {
  test(`positive control: ${tool} with valid input does reach the API`, async () => {
    const client = await connect([FORCE_SSL]);
    const text = await callText(client, tool, args);
    assert.ok(text.includes(API_SENTINEL), `expected the API path to be reached: ${text}`);
    await client.close();
  });
}

const READ_TOOLS = ["youtube_video_get", "youtube_channel_uploads", "youtube_comments_list"];
for (const { tool, args } of validCalls.filter((c) => !READ_TOOLS.includes(c.tool))) {
  test(`${tool} refuses a read-only credential before any API call`, async () => {
    const client = await connect([READONLY]);
    const text = await callText(client, tool, args);
    assert.match(text, /requires one of these OAuth scopes/);
    assert.ok(text.includes(FORCE_SSL), "the accepted scope list should name force-ssl");
    assert.ok(!text.includes(API_SENTINEL), `an API call was attempted: ${text}`);
    await client.close();
  });
}
