import { test, after } from "node:test";
import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";
import type { FetchLike, HttpInit, HttpResponseLike } from "./http.js";
import { fileFingerprint, type ReadAt } from "./video-upload.js";
import { recordKey } from "./upload-state.js";
import type { YouTubeAuth } from "./auth.js";

// Drives the upload tools end to end through an MCP client against a fake
// of Google's side: a stateful resumable-upload endpoint, captions and
// playlistItems. Nothing here reaches the network.

const TOKEN = "ya29.FAKE-ACCESS-TOKEN-never-shown";
const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=FAKE-SESSION-SECRET-123";
const VIDEO_ID = "FAKEVIDEO01";
const UPLOAD = "https://www.googleapis.com/auth/youtube.upload";
const FORCE_SSL = "https://www.googleapis.com/auth/youtube.force-ssl";
const READONLY = "https://www.googleapis.com/auth/youtube.readonly";
const MiB = 1024 * 1024;

const dir = mkdtempSync(join(tmpdir(), "youtube-mcp-upload-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let fileCounter = 0;
function videoFile(bytes: number): string {
  const p = join(dir, `clip-${++fileCounter}.mp4`);
  writeFileSync(p, randomBytes(bytes));
  return p;
}

type Fault = "throw" | "partial-then-throw" | "hang" | "complete-then-hang" | "hold-all-then-308" | "503" | "400";

function response(status: number, headers: Record<string, string> = {}, body = ""): HttpResponseLike {
  const h = new Headers(headers);
  return { status, headers: { get: (n) => h.get(n) }, text: async () => body };
}

// A response whose status line arrived but whose body cannot be read.
function unreadable(status: number): HttpResponseLike {
  return { status, headers: { get: () => null }, text: () => Promise.reject(new TypeError("terminated")) };
}

function hangUntilAbort(signal: AbortSignal, onAbort?: () => void): Promise<never> {
  return new Promise((_, reject) => {
    const fail = () => {
      onAbort?.();
      reject(new DOMException("aborted", "AbortError"));
    };
    if (signal.aborted) fail();
    else signal.addEventListener("abort", fail, { once: true });
  });
}

class FakeGoogle {
  requests: Array<{ method: string; url: string; headers: Record<string, string> }> = [];
  sessionsStarted = 0;
  received = Buffer.alloc(0);
  total = 0;
  complete = false;
  expired = false;
  metadata: any;
  // What Google "stores", given what was requested.
  storeStatus: (requested: any) => any = (r) => ({ ...r, uploadStatus: "uploaded" });
  // Faults applied to successive chunk PUTs, in order.
  chunkFaults: Array<Fault | undefined> = [];
  queryFaults: Array<Fault | undefined> = [];
  msPerChunk = 0;
  now = 0;
  aborted: Promise<void>;
  private markAborted!: () => void;
  captionItems: any[] = [];
  playlistItems: any[] = [];
  playlistStoredPosition: number | undefined = undefined;
  // When set, the playlist listing does not show items yet, as YouTube's
  // can for a few seconds after an insert.
  playlistListLags = false;
  // When set, a playlist insert is stored but its answer never arrives.
  playlistInsertAnswerLost = false;
  captionBody: Buffer | undefined;
  // When set, chunk PUTs answer with this error body (to check redaction).
  chunkErrorBody: string | undefined;
  // How many of the next video-completed answers have an unreadable body.
  unreadableVideoBodies = 0;
  // How many of the next video-completed answers have a body that is not JSON.
  nonJsonVideoBodies = 0;
  // The id the next completed video gets.
  videoId = VIDEO_ID;
  // When set, caption and playlist inserts answer with an unreadable body.
  unreadableInsertBody = false;
  // Called with the count of chunk PUTs received so far.
  onChunk: ((n: number) => void) | undefined;
  private chunksReceived = 0;

  constructor() {
    this.aborted = new Promise((r) => (this.markAborted = r));
  }

  clock = () => this.now;

  // Starts over as if for a new upload session.
  reset(): void {
    this.received = Buffer.alloc(0);
    this.complete = false;
    this.total = 0;
  }

  private videoBody(): string {
    return JSON.stringify({
      kind: "youtube#video",
      id: this.videoId,
      snippet: { title: this.metadata.snippet.title },
      status: this.storeStatus(this.metadata.status),
    });
  }

  private completed(): HttpResponseLike {
    if (this.unreadableVideoBodies > 0) {
      this.unreadableVideoBodies--;
      return unreadable(201);
    }
    if (this.nonJsonVideoBodies > 0) {
      this.nonJsonVideoBodies--;
      return response(201, {}, "<html>upstream proxy page</html>");
    }
    return response(201, {}, this.videoBody());
  }

  private progress(): HttpResponseLike {
    return this.received.length === 0 ? response(308) : response(308, { Range: `bytes=0-${this.received.length - 1}` });
  }

  private apply(fault: Fault | undefined, init: HttpInit, chunk?: { start: number; data: Buffer }): Promise<HttpResponseLike> | undefined {
    switch (fault) {
      case "throw":
        return Promise.reject(new TypeError("fetch failed"));
      case "partial-then-throw":
        // Google keeps the first 256 KiB of the chunk before the link drops.
        this.received = Buffer.concat([this.received, chunk!.data.subarray(0, 256 * 1024)]);
        return Promise.reject(new TypeError("fetch failed"));
      case "hang":
        return hangUntilAbort(init.signal, this.markAborted);
      case "complete-then-hang":
        this.received = Buffer.concat([this.received, chunk!.data]);
        this.complete = this.received.length === this.total;
        return hangUntilAbort(init.signal, this.markAborted);
      case "hold-all-then-308":
        // Google takes the whole chunk but answers as if the upload were not
        // yet complete.
        this.received = Buffer.concat([this.received, chunk!.data]);
        return Promise.resolve(this.progress());
      case "400":
        return Promise.resolve(response(400, {}, JSON.stringify({ error: { message: "Bad Request", errors: [{ reason: "badRequest" }] } })));
      case "503":
        return Promise.resolve(response(503, {}, JSON.stringify({ error: { message: "Backend Error", errors: [{ reason: "backendError" }] } })));
      default:
        return undefined;
    }
  }

  fetch: FetchLike = async (url, init) => {
    this.requests.push({ method: init.method, url, headers: init.headers });
    const u = new URL(url);
    if (init.method === "POST" && u.pathname === "/upload/youtube/v3/videos") {
      this.sessionsStarted++;
      this.metadata = JSON.parse(init.body as string);
      this.total = Number(init.headers["X-Upload-Content-Length"]);
      return response(200, { Location: SESSION });
    }
    if (init.method === "PUT" && url === SESSION) {
      if (this.expired) return response(404);
      const range = init.headers["Content-Range"];
      if (range.startsWith("bytes */")) {
        const r = this.apply(this.queryFaults.shift(), init);
        if (r) return r;
        return this.complete ? this.completed() : this.progress();
      }
      const m = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range)!;
      const start = Number(m[1]);
      const data = Buffer.from(init.body as Uint8Array);
      assert.equal(Number(m[2]) - start + 1, data.length, "Content-Range must match the body length");
      this.now += this.msPerChunk;
      this.onChunk?.(++this.chunksReceived);
      if (this.chunkErrorBody) return response(400, {}, this.chunkErrorBody);
      const r = this.apply(this.chunkFaults.shift(), init, { start, data });
      if (r) return r;
      if (this.complete) return this.completed();
      if (start !== this.received.length) return response(400, {}, JSON.stringify({ error: { message: "non-contiguous" } }));
      this.received = Buffer.concat([this.received, data]);
      if (this.received.length === this.total) {
        this.complete = true;
        return this.completed();
      }
      return this.progress();
    }
    if (u.pathname === "/youtube/v3/captions" && init.method === "GET") {
      return response(200, {}, JSON.stringify({ items: this.captionItems }));
    }
    if (u.pathname === "/upload/youtube/v3/captions" && init.method === "POST") {
      this.captionBody = Buffer.from(init.body as Uint8Array);
      const body = this.captionBody.toString("utf8");
      const meta = JSON.parse(/\{"snippet".*\}/.exec(body)![0]);
      const item = { id: "fake-caption-1", snippet: { ...meta.snippet, trackKind: "standard", status: "serving" } };
      this.captionItems.push(item);
      return this.unreadableInsertBody ? unreadable(200) : response(200, {}, JSON.stringify(item));
    }
    if (u.pathname === "/youtube/v3/playlistItems" && init.method === "GET") {
      const vid = u.searchParams.get("videoId");
      const listed = this.playlistListLags ? [] : this.playlistItems;
      return response(200, {}, JSON.stringify({ items: listed.filter((i) => i.snippet.resourceId.videoId === vid) }));
    }
    if (u.pathname === "/youtube/v3/playlistItems" && init.method === "POST") {
      const req = JSON.parse(init.body as string);
      const item = {
        id: "fake-playlist-item-1",
        snippet: { ...req.snippet, position: this.playlistStoredPosition ?? req.snippet.position ?? this.playlistItems.length },
      };
      this.playlistItems.push(item);
      if (this.playlistInsertAnswerLost) return Promise.reject(new TypeError("fetch failed"));
      return this.unreadableInsertBody ? unreadable(200) : response(200, {}, JSON.stringify(item));
    }
    throw new Error(`unexpected request ${init.method} ${url}`);
  };
}

interface Harness {
  client: Client;
  google: FakeGoogle;
  uploadDir: string;
  tokenRequests: () => number;
}

interface HarnessOptions {
  // Another server's record directory, to run a second server on it.
  uploadDir?: string;
  // When set, the wall clock is wall.t plus the fake monotonic clock, so it
  // moves as chunks take time.
  wall?: { t: number };
  readAt?: ReadAt;
}

let stateCounter = 0;
async function harness(scopes: string[] = [UPLOAD, FORCE_SSL], google = new FakeGoogle(), opts: HarnessOptions = {}): Promise<Harness> {
  const uploadDir = opts.uploadDir ?? join(dir, `state-${++stateCounter}`, "uploads");
  const wall = opts.wall;
  let tokenRequests = 0;
  const server = createServer({
    getAuth: () =>
      ({
        getAccessToken: async () => {
          tokenRequests++;
          return { token: TOKEN };
        },
      }) as unknown as YouTubeAuth,
    getScopes: () => scopes,
    uploadDir,
    fetch: google.fetch,
    ...(opts.readAt ? { readAt: opts.readAt } : {}),
    clock: google.clock,
    sleep: async () => {},
    now: () => (wall ? new Date(wall.t + google.now) : new Date("2030-01-01T00:00:00Z")),
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);
  return { client, google, uploadDir, tokenRequests: () => tokenRequests };
}

// Waits until the server has finished a call the client gave up on (it
// still writes its record after the cancel).
async function serverIdle(h: Harness, filePath: string): Promise<void> {
  for (let i = 0; i < 500; i++) {
    const out = await call(h, "youtube_video_upload_continue", { filePath, dry_run: true });
    if (!/still running on this server/.test(out?.error ?? "")) return;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error("the server stayed busy");
}

// Every record file in the harness's directory, by name.
function recordFiles(h: Harness): Record<string, string> {
  if (!existsSync(h.uploadDir)) return {};
  return Object.fromEntries(readdirSync(h.uploadDir).map((n) => [n, readFileSync(join(h.uploadDir, n), "utf8")]));
}

function allRecordsText(h: Harness): string {
  return Object.values(recordFiles(h)).join("\n");
}

// Calls a tool and returns its parsed JSON result (or the raw text when it is
// not JSON). Every result is checked for leaked secrets.
async function call(h: Harness, name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<any> {
  const res = (await h.client.callTool({ name, arguments: args }, undefined, signal ? { signal } : undefined)) as {
    content: Array<{ type: string; text?: string }>;
  };
  const text = res.content.map((c) => c.text ?? "").join("\n");
  assertNoSecrets(text);
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function assertNoSecrets(text: string): void {
  assert.ok(!text.includes(TOKEN), `access token leaked: ${text}`);
  assert.ok(!text.includes("FAKE-SESSION-SECRET"), `session URI leaked: ${text}`);
  assert.ok(!/Bearer [A-Za-z0-9]/.test(text), `authorization header leaked: ${text}`);
}

const BASE = { title: "A test upload", privacyStatus: "private", selfDeclaredMadeForKids: false, chunkSizeMiB: 1 };

test("an upload that fits in one call completes and reports what YouTube stored", async () => {
  const h = await harness();
  const file = videoFile(2.5 * MiB);
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: file, tags: ["one", "two words"], description: "desc" });
  assert.equal(out.state, "completed");
  assert.equal(out.videoCreated, true);
  assert.equal(out.videoId, VIDEO_ID);
  assert.equal(out.privacyStatus, "private");
  assert.equal(out.uploadStatus, "uploaded");
  assert.equal(out.storedDiffersFromRequested, undefined);
  assert.equal(h.google.sessionsStarted, 1);
  assert.ok(h.google.received.equals(readFileSync(file)), "Google got the file's exact bytes");
  assert.deepEqual(h.google.metadata.snippet.tags, ["one", "two words"]);
  // The session URI is dropped from the record once the upload completes.
  assert.ok(!allRecordsText(h).includes("FAKE-SESSION-SECRET"));
});

test("an upload longer than one call's budget returns progress, and later calls finish it from where Google is", async () => {
  const h = await harness();
  h.google.msPerChunk = 20_000;
  const file = videoFile(3 * MiB);

  const first = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(first.state, "in_progress");
  assert.equal(first.videoCreated, false);
  assert.equal(first.bytesConfirmed, MiB);
  assert.equal(first.totalBytes, 3 * MiB);
  assert.match(first.next, /youtube_video_upload_continue/);

  // While it is in progress its record holds the session (file 0600 in a
  // 0700 directory), and a second start of the same file is refused without
  // any request.
  const names = Object.keys(recordFiles(h));
  assert.equal(names.length, 1);
  assert.ok(allRecordsText(h).includes("FAKE-SESSION-SECRET"));
  assert.equal(statSync(join(h.uploadDir, names[0])).mode & 0o777, 0o600);
  assert.equal(statSync(h.uploadDir).mode & 0o777, 0o700);
  const before = h.google.requests.length;
  const again = await call(h, "youtube_video_upload", { ...BASE, filePath: file, upload_again: true });
  assert.match(again.error, /already in progress/);
  assert.equal(h.google.requests.length, before);

  const second = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(second.state, "in_progress");
  assert.equal(second.bytesConfirmed, 2 * MiB);
  const third = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(third.state, "completed");
  assert.equal(third.videoId, VIDEO_ID);
  assert.equal(h.google.sessionsStarted, 1);
  assert.ok(h.google.received.equals(readFileSync(file)));

  // Asking again after completion answers from the record, sending nothing.
  const n = h.google.requests.length;
  const fourth = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(fourth.videoId, VIDEO_ID);
  assert.equal(h.google.requests.length, n);
  const dup = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.match(dup.error, /already uploaded as video FAKEVIDEO01/);
});

test("after a call that stopped cleanly, continue sends the next chunk at once, and its description and next step say so", async () => {
  const h = await harness();
  h.google.msPerChunk = 20_000;
  const file = videoFile(3 * MiB);
  const first = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(first.bytesConfirmed, MiB);
  assert.doesNotMatch(first.next, /\(it first asks Google how much it holds\)/);
  assert.match(first.next, /from the byte Google last confirmed/);
  const n = h.google.requests.length;
  await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(h.google.requests[n].headers["Content-Range"], `bytes ${MiB}-${2 * MiB - 1}/${3 * MiB}`, "no status query first");
  const { tools } = await h.client.listTools();
  const description = tools.find((t) => t.name === "youtube_video_upload_continue")!.description!;
  assert.doesNotMatch(description, /It first asks Google how many bytes it holds, then/);
  assert.match(description, /When the answer to the last request was not read/);
});

test("a network error mid-chunk is resumed from the byte Google reports, in the same call", async () => {
  const h = await harness();
  h.google.chunkFaults = [undefined, "partial-then-throw"];
  const file = videoFile(3 * MiB);
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(out.state, "completed");
  assert.ok(h.google.received.equals(readFileSync(file)), "no byte skipped or repeated");
  const queries = h.google.requests.filter((r) => r.headers["Content-Range"]?.startsWith("bytes */"));
  assert.equal(queries.length, 1, "one status query after the failure");
});

test("repeated network errors stop the call with progress kept, and continue resumes it", async () => {
  const h = await harness();
  h.google.chunkFaults = [undefined, "partial-then-throw"];
  h.google.queryFaults = ["throw", "503"];
  const file = videoFile(3 * MiB);
  const first = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(first.state, "in_progress");
  assert.equal(first.videoCreated, false);
  assert.equal(first.bytesConfirmed, undefined, "the count is not claimed while unconfirmed");
  assert.equal(first.bytesConfirmedBeforeLastRequest, MiB);
  assert.match(first.lastError, /503/);
  const second = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(second.state, "completed");
  assert.ok(h.google.received.equals(readFileSync(file)));
  assert.equal(h.google.sessionsStarted, 1);
});

test("a cancel mid-chunk stops sending, and continue finds and finishes the same upload", async () => {
  const h = await harness();
  h.google.chunkFaults = [undefined, "hang"];
  const file = videoFile(3 * MiB);
  const ac = new AbortController();
  const pending = call(h, "youtube_video_upload", { ...BASE, filePath: file }, ac.signal);
  // Cancel once the second chunk is in flight.
  while (h.google.requests.length < 3) await new Promise((r) => setImmediate(r));
  ac.abort();
  await assert.rejects(pending);
  await h.google.aborted;
  // Let the server's handler finish after its request was aborted.
  await serverIdle(h, file);
  const requestsAfterCancel = h.google.requests.length;
  for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
  assert.equal(h.google.requests.length, requestsAfterCancel, "nothing more is sent after a cancel");

  const out = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(out.state, "completed");
  assert.equal(h.google.sessionsStarted, 1);
  assert.ok(h.google.received.equals(readFileSync(file)));
});

test("when the client gives up while the last chunk completes, the video is reported as unknown, then found, never uploaded twice", async () => {
  const h = await harness();
  h.google.chunkFaults = [undefined, "complete-then-hang"];
  const file = videoFile(2 * MiB);
  const ac = new AbortController();
  const pending = call(h, "youtube_video_upload", { ...BASE, filePath: file }, ac.signal);
  while (h.google.requests.length < 3) await new Promise((r) => setImmediate(r));
  ac.abort();
  await assert.rejects(pending);
  await h.google.aborted;
  await serverIdle(h, file);

  // The record says the video may exist, and a fresh upload is refused.
  const recorded = await call(h, "youtube_video_upload_continue", { filePath: file, dry_run: true });
  assert.equal(recorded.recorded.videoCreated, "unknown");
  const dup = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.match(dup.error, /already in progress/);

  const out = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(out.state, "completed");
  assert.equal(out.videoId, VIDEO_ID);
  assert.equal(h.google.sessionsStarted, 1);
  const chunkPuts = h.google.requests.filter((r) => r.method === "PUT" && !r.headers["Content-Range"].startsWith("bytes */"));
  assert.equal(chunkPuts.length, 2, "the completed upload was found by a status query, not re-sent");
});

test("stored privacy or publish time that differs from the request is reported plainly", async () => {
  const h = await harness();
  h.google.storeStatus = (r) => ({ privacyStatus: "private", uploadStatus: "uploaded", selfDeclaredMadeForKids: r.selfDeclaredMadeForKids });
  const file = videoFile(MiB);
  const out = await call(h, "youtube_video_upload", { ...BASE, privacyStatus: "public", filePath: file });
  assert.equal(out.state, "completed");
  assert.equal(out.privacyStatus, "private");
  assert.equal(out.requested.privacyStatus, "public");
  assert.ok(out.storedDiffersFromRequested.some((m: string) => /stored privacyStatus "private", not "public"/.test(m)));

  const h2 = await harness();
  h2.google.storeStatus = () => ({ privacyStatus: "private", uploadStatus: "uploaded" });
  const out2 = await call(h2, "youtube_video_upload", { ...BASE, filePath: videoFile(MiB), publishAt: "2030-01-02T15:00:00-05:00" });
  assert.equal(h2.google.metadata.status.publishAt, "2030-01-02T20:00:00.000Z");
  assert.ok(out2.storedDiffersFromRequested.some((m: string) => /no publishAt/.test(m)));
});

test("a matching stored publishAt in another format is not reported as a difference", async () => {
  const h = await harness();
  h.google.storeStatus = (r) => ({ ...r, publishAt: "2030-01-02T20:00:00Z", uploadStatus: "uploaded" });
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: videoFile(MiB), publishAt: "2030-01-02T15:00:00-05:00" });
  assert.equal(out.storedDiffersFromRequested, undefined);
  assert.equal(out.publishAt, "2030-01-02T20:00:00Z");
});

test("dry_run makes no network call and no token request, and shows exactly what would be sent", async () => {
  const h = await harness();
  const file = videoFile(2.5 * MiB);
  const out = await call(h, "youtube_video_upload", {
    ...BASE,
    filePath: file,
    notifySubscribers: false,
    publishAt: "2030-01-05T12:00:00Z",
    dry_run: true,
  });
  assert.equal(out.nothing_sent, true);
  assert.equal(h.google.requests.length, 0);
  assert.equal(h.tokenRequests(), 0);
  assert.ok(!existsSync(h.uploadDir), "a dry run records nothing");
  const start = out.requests[0];
  assert.equal(start.method, "POST");
  assert.match(start.url, /uploadType=resumable/);
  assert.match(start.url, /notifySubscribers=false/);
  assert.equal(start.headers["X-Upload-Content-Length"], String(2.5 * MiB));
  assert.equal(start.headers["X-Upload-Content-Type"], "video/mp4");
  assert.deepEqual(start.body.status, { privacyStatus: "private", selfDeclaredMadeForKids: false, publishAt: "2030-01-05T12:00:00.000Z" });
  assert.match(out.requests[1].step, /3 chunk/);

  for (const [tool, args] of [
    ["youtube_captions_upload", { videoId: VIDEO_ID, filePath: srtFile(), language: "en", name: "English", dry_run: true }],
    ["youtube_playlist_add", { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake01", position: 0, dry_run: true }],
  ] as const) {
    const r = await call(h, tool, args);
    assert.equal(r.nothing_sent, true, tool);
  }
  assert.equal(h.google.requests.length, 0);
  assert.equal(h.tokenRequests(), 0);
});

test("dry_run still runs every check the real call runs", async () => {
  const h = await harness();
  const file = videoFile(MiB);
  const cases: Array<[Record<string, unknown>, RegExp]> = [
    [{ filePath: join(dir, "missing.mp4") }, /not found/],
    [{ filePath: "clip.mp4" }, /must be absolute/],
    [{ filePath: dir }, /not a regular file/],
    [{ filePath: videoFile(0) }, /empty/],
    [{ filePath: file, title: "x".repeat(101) }, /101 characters/],
    [{ filePath: file, title: "a <b>" }, /'<' or '>'/],
    [{ filePath: file, description: "y".repeat(5001) }, /5001 characters/],
    [{ filePath: file, tags: Array.from({ length: 60 }, (_, i) => `tag number ${i}`) }, /tags total/],
    [{ filePath: file, tags: ["a,b"] }, /','/],
    [{ filePath: file, categoryId: "music" }, /categoryId/],
    [{ filePath: file, publishAt: "2030-01-05 12:00" }, /ISO 8601/],
    [{ filePath: file, publishAt: "2030-02-30T12:00:00Z" }, /ISO 8601/],
    [{ filePath: file, publishAt: "2029-12-31T12:00:00Z" }, /minutes from now/],
    [{ filePath: file, publishAt: "2030-01-01T00:05:00Z" }, /minutes from now/],
    [{ filePath: file, privacyStatus: "public", publishAt: "2030-01-05T12:00:00Z" }, /needs privacyStatus "private"/],
    [{ filePath: file, chunkSizeMiB: 1.5 }, /chunkSizeMiB/],
  ];
  for (const [args, expect] of cases) {
    const out = await call(h, "youtube_video_upload", { ...BASE, ...args, dry_run: true });
    assert.match(out.error, expect, JSON.stringify(args));
  }
  const unscoped = await harness([READONLY]);
  const out = await call(unscoped, "youtube_video_upload", { ...BASE, filePath: file, dry_run: true });
  assert.match(out.error, /requires one of these OAuth scopes/);
  assert.equal(h.google.requests.length + unscoped.google.requests.length, 0);
});

test("a credential without an accepted scope is refused before any request, with each method's own scope list", async () => {
  const h = await harness([READONLY]);
  const cases: Array<[string, Record<string, unknown>, string[]]> = [
    ["youtube_video_upload", { ...BASE, filePath: videoFile(MiB) }, ["youtube.upload", "youtube.force-ssl", "youtubepartner", "auth/youtube,"]],
    ["youtube_captions_upload", { videoId: VIDEO_ID, filePath: srtFile(), language: "en", name: "" }, ["youtube.force-ssl", "youtubepartner"]],
    ["youtube_playlist_add", { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake01" }, ["youtube.force-ssl", "youtubepartner", "auth/youtube,"]],
  ];
  for (const [tool, args, scopes] of cases) {
    const out = await call(h, tool, args);
    assert.match(out.error, /requires one of these OAuth scopes/, tool);
    for (const s of scopes) assert.ok(out.error.includes(s), `${tool} should accept ${s}`);
  }
  const captionErr = (await call(h, "youtube_captions_upload", cases[1][1])).error as string;
  assert.ok(!captionErr.includes("youtube.upload"), "captions.insert does not accept youtube.upload");
  assert.equal(h.google.requests.length, 0);
  assert.equal(h.tokenRequests(), 0);

  // youtube.upload alone is enough for a video upload.
  const uploadOnly = await harness([UPLOAD]);
  const out = await call(uploadOnly, "youtube_video_upload", { ...BASE, filePath: videoFile(MiB) });
  assert.equal(out.state, "completed");
});

test("unknown arguments are refused before anything is sent", async () => {
  const h = await harness();
  const cases: Array<[string, Record<string, unknown>]> = [
    ["youtube_video_upload", { ...BASE, filePath: videoFile(MiB), privacy: "public" }],
    ["youtube_video_upload", { ...BASE, filePath: videoFile(MiB), publish_at: "2030-01-05T12:00:00Z" }],
    ["youtube_video_upload_continue", { filePath: "/x.mp4", force: true }],
    ["youtube_video_upload_abandon", { filePath: "/x.mp4", dry_run: true }],
    ["youtube_captions_upload", { videoId: VIDEO_ID, filePath: srtFile(), language: "en", name: "", lang: "fr" }],
    ["youtube_playlist_add", { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake01", pos: 1 }],
  ];
  for (const [tool, args] of cases) {
    const out = await call(h, tool, args);
    const text = typeof out === "string" ? out : JSON.stringify(out);
    assert.match(text, /Unknown argument/, `${tool}: ${text}`);
  }
  assert.equal(h.google.requests.length, 0);
});

test("an expired session reports that no video was created and allows a fresh start", async () => {
  const h = await harness();
  h.google.msPerChunk = 30_000;
  const file = videoFile(3 * MiB);
  const first = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(first.state, "in_progress");
  h.google.expired = true;
  const second = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(second.state, "expired");
  assert.equal(second.videoCreated, false);
  h.google.expired = false;
  h.google.received = Buffer.alloc(0);
  h.google.msPerChunk = 0;
  const third = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(third.state, "completed");
});

test("abandon drops an upload without asking Google when its last bytes were never sent", async () => {
  const h = await harness();
  h.google.msPerChunk = 30_000;
  const file = videoFile(3 * MiB);
  await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  const n = h.google.requests.length;
  const out = await call(h, "youtube_video_upload_abandon", { filePath: file });
  assert.equal(out.state, "abandoned");
  assert.equal(out.videoCreated, false);
  assert.equal(h.google.requests.length, n);
  assert.ok(!allRecordsText(h).includes("FAKE-SESSION-SECRET"));
});

test("abandon after the last bytes were sent asks Google first and refuses if the video exists", async () => {
  const h = await harness();
  h.google.chunkFaults = ["complete-then-hang"];
  const file = videoFile(MiB);
  const ac = new AbortController();
  const pending = call(h, "youtube_video_upload", { ...BASE, filePath: file }, ac.signal);
  while (h.google.requests.length < 2) await new Promise((r) => setImmediate(r));
  ac.abort();
  await assert.rejects(pending);
  await h.google.aborted;
  await serverIdle(h, file);
  const out = await call(h, "youtube_video_upload_abandon", { filePath: file });
  assert.equal(out.state, "completed");
  assert.equal(out.videoId, VIDEO_ID);
  assert.match(out.note, /not abandoned/);
});

// Uploads a 1 MiB file whose only chunk Google holds in full while answering
// 308, so the video is neither confirmed nor ruled out.
async function leaveAllBytesHeld(h: Harness): Promise<string> {
  h.google.chunkFaults = ["hold-all-then-308"];
  const file = videoFile(MiB);
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(out.state, "in_progress");
  assert.equal(out.videoCreated, "unknown");
  assert.match(out.stoppedBecause, /holds every byte/);
  return file;
}

test("when Google holds every byte without confirming the video, a later server only sends a status query, then reads the video", async () => {
  const first = await harness();
  const file = await leaveAllBytesHeld(first);
  const google = first.google;
  const [recordName] = Object.keys(recordFiles(first));
  const recordPath = join(first.uploadDir, recordName);
  const onDisk = JSON.parse(readFileSync(recordPath, "utf8"));
  assert.equal(onDisk.offsetKnown, false, "the record says the next step is a status query");
  assert.equal(onDisk.bytesConfirmed, MiB);
  assert.equal(onDisk.finalBytesSent, true);

  // A new server on the same record directory has only the record on disk.
  const second = await harness(undefined, google, { uploadDir: first.uploadDir });
  const n = google.requests.length;
  const pending = await call(second, "youtube_video_upload_continue", { filePath: file });
  assert.equal(pending.state, "in_progress");
  assert.equal(pending.videoCreated, "unknown");
  const sent = google.requests.slice(n);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].headers["Content-Range"], `bytes */${MiB}`);
  assert.equal(sent[0].headers["Content-Length"], "0");

  // Even a record that claims a known offset with every byte confirmed gets
  // only a status query, never a chunk with no bytes.
  writeFileSync(recordPath, JSON.stringify({ ...JSON.parse(readFileSync(recordPath, "utf8")), offsetKnown: true }, null, 2));
  google.complete = true;
  const third = await harness(undefined, google, { uploadDir: first.uploadDir });
  const m = google.requests.length;
  const done = await call(third, "youtube_video_upload_continue", { filePath: file });
  assert.equal(done.state, "completed");
  assert.equal(done.videoId, VIDEO_ID);
  assert.ok(google.requests.slice(m).every((r) => r.headers["Content-Range"] === `bytes */${MiB}`));
  assert.equal(google.sessionsStarted, 1);
});

test("when Google holds every byte, a refused status query keeps the outcome unknown and a fresh upload is refused", async () => {
  const first = await harness();
  const file = await leaveAllBytesHeld(first);
  const google = first.google;
  google.queryFaults = ["400"];
  google.chunkFaults = ["400"];

  const second = await harness(undefined, google, { uploadDir: first.uploadDir });
  const out = await call(second, "youtube_video_upload_continue", { filePath: file });
  assert.equal(out.state, "in_progress");
  assert.equal(out.videoCreated, "unknown");
  assert.match(out.lastError, /HTTP 400/);
  assert.ok(allRecordsText(second).includes("FAKE-SESSION-SECRET"), "the session is kept for a later status query");

  const n = google.requests.length;
  const again = await call(second, "youtube_video_upload", { ...BASE, filePath: file });
  assert.match(again.error, /already in progress/);
  assert.equal(google.requests.length, n);
  assert.equal(google.sessionsStarted, 1);
});

function srtFile(content = "1\n00:00:01,000 --> 00:00:03,000\nHello there\n\n2\n00:00:04,000 --> 00:00:06,000\nSecond line\n"): string {
  const p = join(dir, `captions-${++fileCounter}.srt`);
  writeFileSync(p, content);
  return p;
}

test("captions upload sends the file's exact bytes with the snippet, and a repeat finds the existing track", async () => {
  const h = await harness();
  const file = srtFile();
  const out = await call(h, "youtube_captions_upload", { videoId: VIDEO_ID, filePath: file, language: "en", name: "English" });
  assert.equal(out.inserted, true);
  assert.equal(out.captionId, "fake-caption-1");
  assert.equal(out.language, "en");
  assert.equal(out.format, "srt");
  const post = h.google.requests.find((r) => r.method === "POST")!;
  assert.match(post.url, /uploadType=multipart/);
  assert.match(post.headers["Content-Type"], /^multipart\/related; boundary=/);
  const sent = h.google.captionBody!;
  assert.ok(sent.includes(readFileSync(file)), "the caption file's bytes are in the request unchanged");
  assert.match(sent.toString("utf8"), /"snippet":\{"videoId":"FAKEVIDEO01","language":"en","name":"English"\}/);

  const again = await call(h, "youtube_captions_upload", { videoId: VIDEO_ID, filePath: file, language: "en", name: "English" });
  assert.equal(again.inserted, false);
  assert.equal(again.alreadyExists, true);
  assert.equal(h.google.requests.filter((r) => r.method === "POST").length, 1);
});

test("a caption track stored with a differently cased language tag counts as the same track", async () => {
  const h = await harness();
  h.google.captionItems.push({ id: "existing-caption", snippet: { language: "en-US", name: "English", trackKind: "standard" } });
  const out = await call(h, "youtube_captions_upload", { videoId: VIDEO_ID, filePath: srtFile(), language: "en-us", name: "English" });
  assert.equal(out.inserted, false);
  assert.equal(out.captionId, "existing-caption");
  assert.equal(h.google.requests.filter((r) => r.method === "POST").length, 0, "no second track was inserted");
});

test("playlist add inserts once, reports a stored position that differs, and a repeat finds the item", async () => {
  const h = await harness();
  h.google.playlistStoredPosition = 4;
  const out = await call(h, "youtube_playlist_add", { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake01", position: 0 });
  assert.equal(out.inserted, true);
  assert.equal(out.position, 4);
  assert.match(out.positionDiffers, /stored position 4, not 0/);
  const again = await call(h, "youtube_playlist_add", { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake01" });
  assert.equal(again.inserted, false);
  assert.equal(again.alreadyInPlaylist, true);
  assert.equal(h.google.requests.filter((r) => r.method === "POST").length, 1);
});

test("captions and playlist refuse malformed input before any request", async () => {
  const h = await harness();
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["youtube_captions_upload", { videoId: "bad", filePath: srtFile(), language: "en", name: "" }, /11-character/],
    ["youtube_captions_upload", { videoId: VIDEO_ID, filePath: srtFile(), language: "english!", name: "" }, /BCP-47/],
    ["youtube_captions_upload", { videoId: VIDEO_ID, filePath: srtFile(), language: "en", name: "é".repeat(76) }, /152 bytes/],
    ["youtube_captions_upload", { videoId: VIDEO_ID, filePath: srtFile("just some words\n"), language: "en", name: "" }, /not SubRip/],
    ["youtube_captions_upload", { videoId: VIDEO_ID, filePath: "captions.srt", language: "en", name: "" }, /must be absolute/],
    ["youtube_playlist_add", { videoId: VIDEO_ID, playlistId: "bad id" }, /playlistId must be/],
    ["youtube_playlist_add", { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake01", position: -1 }, /position|too_small|>=0/i],
  ];
  for (const [tool, args, expect] of cases) {
    const out = await call(h, tool, args);
    const text = typeof out === "string" ? out : JSON.stringify(out);
    assert.match(text, expect, `${tool} ${JSON.stringify(args)}`);
  }
  assert.equal(h.google.requests.length, 0);
});

test("an error from Google that echoes a secret is redacted in the result", async () => {
  const h = await harness();
  h.google.chunkErrorBody = JSON.stringify({
    error: { message: `bad request to ${SESSION} with Authorization: Bearer ${TOKEN}`, errors: [{ reason: "badRequest" }] },
  });
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: videoFile(MiB) });
  assert.equal(out.state, "failed");
  assert.equal(out.videoCreated, false);
  assert.match(out.error, /HTTP 400/);
  assert.match(out.error, /\[redacted\]/);
});

test("a record that cannot be parsed is left alone and an upload of its content is refused", async () => {
  const h = await harness();
  const file = videoFile(MiB);
  const recordPath = join(h.uploadDir, `${recordKey(await fileFingerprint(file, MiB))}.1.json`);
  mkdirSync(h.uploadDir, { recursive: true });
  writeFileSync(recordPath, "{not json");
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.match(out.error, /could not be read as JSON/);
  assert.equal(readFileSync(recordPath, "utf8"), "{not json");
  assert.equal(h.google.requests.length, 0);
  // Other content is unaffected by it.
  assert.equal((await call(h, "youtube_video_upload", { ...BASE, filePath: videoFile(MiB) })).state, "completed");
});

// Sends a 2 MiB file whose last chunk completes at Google while the client
// gives up, leaving the outcome unknown on this server.
async function leaveOutcomeUnknown(h: Harness): Promise<string> {
  h.google.chunkFaults = [undefined, "complete-then-hang"];
  const file = videoFile(2 * MiB);
  const ac = new AbortController();
  const pending = call(h, "youtube_video_upload", { ...BASE, filePath: file }, ac.signal);
  while (h.google.requests.length < 3) await new Promise((r) => setImmediate(r));
  ac.abort();
  await assert.rejects(pending);
  await h.google.aborted;
  await serverIdle(h, file);
  return file;
}

function chunkPuts(h: Harness) {
  return h.google.requests.filter((r) => r.method === "PUT" && !r.headers["Content-Range"].startsWith("bytes */"));
}

test("a file moved after its outcome went unknown is matched by content: a new upload is refused, and continue at the new path reports the first video", async () => {
  const h = await harness();
  const file = await leaveOutcomeUnknown(h);
  const moved = file.replace(/\.mp4$/, "-moved.mp4");
  renameSync(file, moved);

  const dup = await call(h, "youtube_video_upload", { ...BASE, filePath: moved });
  assert.match(dup.error, /already in progress/);
  assert.ok(dup.error.includes(file), "the refusal names the recorded upload's path");
  assert.equal(h.google.sessionsStarted, 1);

  const dry = await call(h, "youtube_video_upload_continue", { filePath: moved, dry_run: true });
  assert.equal(dry.recorded.videoCreated, "unknown");
  assert.match(dry.would, /ask Google whether the upload completed/);

  const out = await call(h, "youtube_video_upload_continue", { filePath: moved });
  assert.equal(out.state, "completed");
  assert.equal(out.videoId, VIDEO_ID);
  // The path the upload began from no longer holds the file, and a path
  // alone never finds a record.
  const byOldPath = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.match(byOldPath.error, /not found/);
  assert.equal(byOldPath.videoId, undefined);
  assert.equal(h.google.sessionsStarted, 1);
  assert.equal(chunkPuts(h).length, 2);
});

test("a file touched after its outcome went unknown still resolves to the video", async () => {
  const h = await harness();
  const file = await leaveOutcomeUnknown(h);
  const later = new Date(statSync(file).mtimeMs + 60_000);
  utimesSync(file, later, later);
  const out = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(out.state, "completed");
  assert.equal(out.videoId, VIDEO_ID);
  assert.equal(chunkPuts(h).length, 2, "found by a status query, nothing re-sent");
});

test("an upload in progress continues from a moved, unchanged file", async () => {
  const h = await harness();
  h.google.msPerChunk = 20_000;
  const file = videoFile(3 * MiB);
  const first = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(first.bytesConfirmed, MiB);
  const moved = file.replace(/\.mp4$/, "-moved.mp4");
  renameSync(file, moved);
  const second = await call(h, "youtube_video_upload_continue", { filePath: moved });
  assert.equal(second.bytesConfirmed, 2 * MiB);
  const third = await call(h, "youtube_video_upload_continue", { filePath: moved });
  assert.equal(third.state, "completed");
  assert.equal(h.google.sessionsStarted, 1);
  assert.ok(h.google.received.equals(readFileSync(moved)));
});

test("a copy of an uploaded file at another path is refused unless upload_again is set", async () => {
  const h = await harness();
  const file = videoFile(MiB);
  assert.equal((await call(h, "youtube_video_upload", { ...BASE, filePath: file })).state, "completed");
  const copy = file.replace(/\.mp4$/, "-copy.mp4");
  copyFileSync(file, copy);
  const dup = await call(h, "youtube_video_upload", { ...BASE, filePath: copy });
  assert.match(dup.error, /already uploaded as video FAKEVIDEO01/);
  assert.equal(h.google.sessionsStarted, 1);
  h.google.reset();
  h.google.videoId = "FAKEVIDEO02";
  const again = await call(h, "youtube_video_upload", { ...BASE, filePath: copy, upload_again: true });
  assert.equal(again.state, "completed");
  assert.equal(h.google.sessionsStarted, 2);
  // The earlier video's record is kept beside the new one, and the content
  // now resolves to the newer video.
  const states = Object.values(recordFiles(h)).map((t) => JSON.parse(t).video?.videoId);
  assert.deepEqual(states.sort(), ["FAKEVIDEO01", "FAKEVIDEO02"]);
  assert.equal((await call(h, "youtube_video_upload_continue", { filePath: file })).videoId, "FAKEVIDEO02");
  // A third upload still needs upload_again, though the latest record is the second.
  assert.match((await call(h, "youtube_video_upload", { ...BASE, filePath: file })).error, /already uploaded as video FAKEVIDEO02/);
});

test("no chunk is sent that could still be in flight at publishAt: the call stops before the final chunk and says why", async () => {
  const wall = { t: Date.parse("2030-01-01T00:00:00Z") };
  const h = await harness(undefined, new FakeGoogle(), { wall });
  h.google.msPerChunk = 30_000;
  const file = videoFile(2 * MiB);
  const first = await call(h, "youtube_video_upload", { ...BASE, filePath: file, publishAt: "2030-01-01T00:11:00Z" });
  assert.equal(first.state, "in_progress");
  assert.equal(first.bytesConfirmed, MiB);
  // The next call starts 2 s before publishAt; its chunk would take 30 s.
  wall.t = Date.parse("2030-01-01T00:10:58Z") - h.google.now;
  const sentBefore = chunkPuts(h).length;

  const dry = await call(h, "youtube_video_upload_continue", { filePath: file, dry_run: true });
  assert.match(dry.would, /no video bytes/);
  assert.match(dry.because, /publishAt/);

  const out = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(chunkPuts(h).length, sentBefore, "the final chunk was not sent");
  assert.equal(out.state, "in_progress");
  assert.equal(out.videoCreated, false);
  assert.match(out.error, /publishAt/);
  assert.equal(h.google.complete, false);
});

test("a second server in the same process cannot run an upload another is running, and carries it on afterwards", async () => {
  const google = new FakeGoogle();
  google.chunkFaults = [undefined, "hang"];
  const a = await harness(undefined, google);
  const b = await harness(undefined, google, { uploadDir: a.uploadDir });
  const file = videoFile(3 * MiB);
  const ac = new AbortController();
  const pending = call(a, "youtube_video_upload", { ...BASE, filePath: file }, ac.signal);
  while (google.requests.length < 3) await new Promise((r) => setImmediate(r));
  const n = google.requests.length;

  const cont = await call(b, "youtube_video_upload_continue", { filePath: file });
  assert.match(cont.error, /Another call in this server process/);
  const abandon = await call(b, "youtube_video_upload_abandon", { filePath: file });
  assert.match(abandon.error, /Another call in this server process/);
  assert.equal(google.requests.length, n, "the second process sent nothing");

  ac.abort();
  await assert.rejects(pending);
  await google.aborted;
  await serverIdle(a, file);
  const done = await call(b, "youtube_video_upload_continue", { filePath: file });
  assert.equal(done.state, "completed");
  assert.equal(google.sessionsStarted, 1);
  assert.ok(google.received.equals(readFileSync(file)));
});

test("continue's dry run refuses a changed file exactly as the real call does", async () => {
  const h = await harness();
  h.google.msPerChunk = 20_000;
  const file = videoFile(3 * MiB);
  await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  const later = new Date(statSync(file).mtimeMs + 5_000);
  utimesSync(file, later, later);
  const n = h.google.requests.length;
  const dry = await call(h, "youtube_video_upload_continue", { filePath: file, dry_run: true });
  const real = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.match(real.error, /file has changed/);
  assert.equal(dry.error, real.error);
  assert.equal(h.google.requests.length, n);
});

test("a completed upload whose answer cannot be read is reported as created with its id unknown, and continue reads the video", async () => {
  const h = await harness();
  h.google.unreadableVideoBodies = 1;
  const file = videoFile(MiB);
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(out.state, "completed_id_unknown");
  assert.equal(out.videoCreated, true);
  assert.match(out.error, /id could not be read/);
  assert.match(out.next, /youtube_video_upload_continue/);
  const dup = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.ok(dup.error, "a second upload is refused");
  const after = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(after.state, "completed");
  assert.equal(after.videoId, VIDEO_ID);
  assert.equal(h.google.sessionsStarted, 1);
  assert.equal(chunkPuts(h).length, 1);
});

test("an error reading the file mid-upload still reports whether a video exists and what to do next", async () => {
  const h = await harness();
  const file = videoFile(3 * MiB);
  h.google.onChunk = (n) => {
    if (n === 1) truncateSync(file, MiB + MiB / 2);
  };
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(out.state, "in_progress");
  assert.equal(out.videoCreated, false);
  assert.match(out.lastError, /shorter/);
  assert.ok(out.next);
});

test("a caption or playlist insert whose answer cannot be read says it was accepted and a repeat is safe", async () => {
  const h = await harness();
  h.google.unreadableInsertBody = true;
  const cap = await call(h, "youtube_captions_upload", { videoId: VIDEO_ID, filePath: srtFile(), language: "en", name: "English" });
  const pl = await call(h, "youtube_playlist_add", { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake01" });
  for (const out of [cap, pl]) {
    assert.equal(out.inserted, true, JSON.stringify(out));
    assert.match(out.note, /could not be read/);
    assert.match(out.note, /safe/);
  }
});

// Writes `bytes` of fresh random content to `path`, replacing what is there.
function overwrite(path: string, bytes: number): void {
  writeFileSync(path, randomBytes(bytes));
}

test("property 2: continue never reports a video for content other than the file now at the path", async () => {
  const h = await harness();
  const path = videoFile(MiB);
  assert.equal((await call(h, "youtube_video_upload", { ...BASE, filePath: path })).videoId, VIDEO_ID);

  // Different content, started elsewhere and left in progress, is then moved
  // onto the path the first video came from.
  h.google.reset();
  h.google.videoId = "FAKEVIDEO02";
  h.google.msPerChunk = 30_000;
  const other = videoFile(2 * MiB);
  assert.equal((await call(h, "youtube_video_upload", { ...BASE, filePath: other })).state, "in_progress");
  renameSync(other, path);
  h.google.msPerChunk = 0;
  const n = h.google.requests.length;
  const out = await call(h, "youtube_video_upload_continue", { filePath: path });
  assert.equal(out.state, "completed");
  assert.equal(out.videoId, "FAKEVIDEO02", "the upload of the content now at the path, not the earlier video");
  assert.ok(h.google.requests.length > n, "it went to Google to finish the upload");
  assert.ok(h.google.received.equals(readFileSync(path)));

  // Content with no upload at all, at the same path: no video is reported.
  overwrite(path, MiB);
  const none = await call(h, "youtube_video_upload_continue", { filePath: path });
  assert.match(none.error, /No upload of this file's content is recorded/);
  assert.equal(none.videoId, undefined);
  const dry = await call(h, "youtube_video_upload_continue", { filePath: path, dry_run: true });
  assert.match(dry.error, /No upload of this file's content is recorded/);
  const abandon = await call(h, "youtube_video_upload_abandon", { filePath: path });
  assert.match(abandon.error, /No upload of this file's content is recorded/);
});

test("property 3: new content at a path used before uploads normally", async () => {
  const h = await harness();
  const path = videoFile(MiB);
  assert.equal((await call(h, "youtube_video_upload", { ...BASE, filePath: path })).videoId, VIDEO_ID);
  overwrite(path, MiB);
  h.google.reset();
  h.google.videoId = "FAKEVIDEO02";
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: path });
  assert.equal(out.state, "completed");
  assert.equal(out.videoId, "FAKEVIDEO02");
  assert.equal(h.google.sessionsStarted, 2);
  assert.ok(h.google.received.equals(readFileSync(path)));
});

test("property 5: time spent fingerprinting the file counts against the call's budget", async () => {
  const google = new FakeGoogle();
  const slowRead: ReadAt = async (path, position, length) => {
    google.now += 22_000; // a file fetched from cloud storage on first read
    const buf = Buffer.alloc(length);
    const fh = await import("node:fs/promises").then((m) => m.open(path, "r"));
    try {
      await fh.read(buf, 0, length, position);
    } finally {
      await fh.close();
    }
    return buf;
  };
  const h = await harness(undefined, google, { readAt: slowRead });
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: videoFile(2 * MiB) });
  assert.match(out.error, /time ran out/);
  assert.equal(google.requests.length, 0, "no request starts once the budget is spent");
  assert.equal(h.tokenRequests(), 0);
  assert.deepEqual(recordFiles(h), {}, "nothing is recorded");
});

test("property 5: a chunk whose read used up the call's time is not sent", async () => {
  const google = new FakeGoogle();
  let reads = 0;
  let slowFrom = Infinity;
  const readAt: ReadAt = async (path, position, length) => {
    if (++reads >= slowFrom) google.now += 40_000;
    const { open } = await import("node:fs/promises");
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(length);
      await fh.read(buf, 0, length, position);
      return buf;
    } finally {
      await fh.close();
    }
  };
  const h = await harness(undefined, google, { readAt });
  google.msPerChunk = 30_000;
  const file = videoFile(2 * MiB);
  assert.equal((await call(h, "youtube_video_upload", { ...BASE, filePath: file })).bytesConfirmed, MiB);
  // The continue call's two fingerprint reads are fast; reading the chunk takes 40 s.
  reads = 0;
  slowFrom = 3;
  const sent = chunkPuts(h).length;
  const out = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(chunkPuts(h).length, sent, "the chunk was not sent after its read used up the budget");
  assert.equal(out.state, "in_progress");
  assert.equal(out.videoCreated, false, "the record does not claim the last bytes went out");
  assert.match(out.stoppedBecause, /time ran out/);
});

test("property 5: the publishAt guard is checked after the chunk is read, against the wall clock at that moment", async () => {
  const wall = { t: Date.parse("2030-01-01T00:00:00Z") };
  const google = new FakeGoogle();
  let reads = 0;
  let jumpOnRead = Infinity;
  const readAt: ReadAt = async (path, position, length) => {
    // The wall clock jumps (the machine slept) while the chunk is read; the
    // monotonic clock does not move.
    if (++reads === jumpOnRead) wall.t += 60_000;
    const { open } = await import("node:fs/promises");
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(length);
      await fh.read(buf, 0, length, position);
      return buf;
    } finally {
      await fh.close();
    }
  };
  const h = await harness(undefined, google, { wall, readAt });
  google.msPerChunk = 30_000;
  const file = videoFile(2 * MiB);
  const publishAt = "2030-01-01T00:11:00Z";
  assert.equal((await call(h, "youtube_video_upload", { ...BASE, filePath: file, publishAt })).bytesConfirmed, MiB);
  // The continue call starts 50 s before publishAt: its final chunk could be
  // in flight for at most 44 s, so it may go. The read then takes a minute
  // of wall-clock time.
  google.msPerChunk = 0;
  wall.t = Date.parse(publishAt) - 50_000 - google.now;
  // Reads 1 and 2 fingerprint the file; read 3 is the chunk.
  reads = 0;
  jumpOnRead = 3;
  const sent = chunkPuts(h).length;
  const out = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(chunkPuts(h).length, sent, "the final chunk was not sent");
  assert.equal(google.complete, false);
  assert.match(out.error, /publishAt/);
  assert.equal(out.videoCreated, false);
});

test("property 6: a 201 whose body is not JSON is recorded as completed with the id unknown, keeping the session to read it", async () => {
  const h = await harness();
  h.google.nonJsonVideoBodies = 1;
  const file = videoFile(MiB);
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(out.state, "completed_id_unknown");
  assert.equal(out.videoCreated, true);
  assert.equal(out.videoId, undefined);
  assert.match(out.error, /not JSON/);
  assert.match(out.next, /youtube_video_upload_continue/);
  const records = Object.values(recordFiles(h)).map((t) => JSON.parse(t));
  assert.equal(records.length, 1);
  assert.equal(records[0].state, "completed_id_unknown");
  assert.equal(records[0].video, undefined, "no video id is recorded, empty or otherwise");
  assert.ok(records[0].sessionUri, "the session is kept so the id can be read");
  assert.match((await call(h, "youtube_video_upload", { ...BASE, filePath: file })).error, /already uploaded/);
  assert.match((await call(h, "youtube_video_upload_abandon", { filePath: file })).error, /nothing to abandon/);

  const after = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(after.state, "completed");
  assert.equal(after.videoId, VIDEO_ID);
  assert.equal(h.google.sessionsStarted, 1);
  assert.equal(chunkPuts(h).length, 1, "the id was read with a status query, nothing re-sent");
  assert.ok(!allRecordsText(h).includes("FAKE-SESSION-SECRET"));
});

test("property 6: when the session has expired, an unknown id stays unknown and the video is never reported missing", async () => {
  const h = await harness();
  h.google.nonJsonVideoBodies = 1;
  const file = videoFile(MiB);
  await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  h.google.expired = true;
  const out = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(out.state, "completed_id_unknown");
  assert.equal(out.videoCreated, true);
  assert.match(out.next, /channel's uploads/);
  const again = await call(h, "youtube_video_upload_continue", { filePath: file });
  assert.equal(again.state, "completed_id_unknown");
  assert.ok(!allRecordsText(h).includes("FAKE-SESSION-SECRET"));
  // With the session gone, no refusal sends the caller to continue, which
  // can no longer read the id.
  const n = h.google.requests.length;
  const refused = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.match(refused.error, /youtube_channel_uploads/);
  assert.match(refused.error, /upload_again: true/);
  assert.doesNotMatch(refused.error, /youtube_video_upload_continue/);
  const notAbandoned = await call(h, "youtube_video_upload_abandon", { filePath: file });
  assert.match(notAbandoned.error, /nothing to abandon/);
  assert.match(notAbandoned.error, /youtube_channel_uploads/);
  assert.doesNotMatch(notAbandoned.error, /youtube_video_upload_continue/);
  assert.equal(h.google.requests.length, n, "nothing was sent");
});

// Rewrites the owner of every record in the harness's directory.
function setOwner(h: Harness, owner: Record<string, unknown>): string[] {
  const paths: string[] = [];
  for (const name of readdirSync(h.uploadDir)) {
    const path = join(h.uploadDir, name);
    const record = JSON.parse(readFileSync(path, "utf8"));
    record.owner = owner;
    writeFileSync(path, JSON.stringify(record));
    paths.push(path);
  }
  return paths;
}

test("an upload whose owner exited is carried on even when an unrelated process now has its pid; a record without the owner's start time names its file", async () => {
  const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1 << 30)"], { stdio: "ignore" });
  const pid = unrelated.pid!;
  const exitedOwner = { pid, id: "exited-server", started: "Thu Jan  1 00:00:00 1970" };
  try {
    const cont = await harness();
    cont.google.msPerChunk = 20_000;
    const file = videoFile(3 * MiB);
    assert.equal((await call(cont, "youtube_video_upload", { ...BASE, filePath: file })).state, "in_progress");
    setOwner(cont, exitedOwner);
    const sent = chunkPuts(cont).length;
    const out = await call(cont, "youtube_video_upload_continue", { filePath: file });
    assert.equal(out.error, undefined, JSON.stringify(out));
    assert.ok(chunkPuts(cont).length > sent, "the upload was taken over and carried on");
    assert.equal(JSON.parse(Object.values(recordFiles(cont))[0]).owner.pid, process.pid);

    const drop = await harness();
    drop.google.msPerChunk = 20_000;
    const other = videoFile(3 * MiB);
    await call(drop, "youtube_video_upload", { ...BASE, filePath: other });
    setOwner(drop, exitedOwner);
    assert.equal((await call(drop, "youtube_video_upload_abandon", { filePath: other })).state, "abandoned");

    const legacy = await harness();
    legacy.google.msPerChunk = 20_000;
    const third = videoFile(3 * MiB);
    await call(legacy, "youtube_video_upload", { ...BASE, filePath: third });
    const [path] = setOwner(legacy, { pid, id: "older-server" });
    const n = legacy.google.requests.length;
    const refused = await call(legacy, "youtube_video_upload_abandon", { filePath: third });
    assert.match(refused.error, /could not be verified/);
    assert.ok(refused.error.includes(path), `the record file is named: ${refused.error}`);
    assert.equal(legacy.google.requests.length, n);
  } finally {
    unrelated.kill("SIGKILL");
  }
});

test("while a completed upload's id is unread, upload_again is refused until continue reads it", async () => {
  const h = await harness();
  h.google.nonJsonVideoBodies = 1;
  const file = videoFile(MiB);
  assert.equal((await call(h, "youtube_video_upload", { ...BASE, filePath: file })).state, "completed_id_unknown");
  const n = h.google.requests.length;
  const refused = await call(h, "youtube_video_upload", { ...BASE, filePath: file, upload_again: true });
  assert.match(refused.error, /youtube_video_upload_continue with this filePath first/);
  assert.doesNotMatch(refused.error, /call again with upload_again/);
  assert.equal(h.google.requests.length, n, "nothing was sent");
  assert.equal(Object.keys(recordFiles(h)).length, 1, "no new record");
  const plain = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.doesNotMatch(plain.error, /call again with upload_again/);

  assert.equal((await call(h, "youtube_video_upload_continue", { filePath: file })).videoId, VIDEO_ID);
  h.google.reset();
  h.google.videoId = "FAKEVIDEO02";
  const again = await call(h, "youtube_video_upload", { ...BASE, filePath: file, upload_again: true });
  assert.equal(again.state, "completed");
  assert.equal(again.videoId, "FAKEVIDEO02");
});

test("a different file put at the path between two chunks of one call supplies no chunk", async () => {
  const h = await harness();
  const file = videoFile(3 * MiB);
  const original = readFileSync(file);
  const replacement = file.replace(/\.mp4$/, "-replacement.mp4");
  writeFileSync(replacement, randomBytes(3 * MiB));
  const later = new Date(statSync(file).mtimeMs + 5_000);
  utimesSync(replacement, later, later);
  h.google.onChunk = (n) => {
    if (n === 1) renameSync(replacement, file);
  };
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(chunkPuts(h).length, 1, "no chunk was sent after the file was replaced");
  assert.ok(h.google.received.equals(original.subarray(0, MiB)));
  assert.equal(out.state, "in_progress");
  assert.equal(out.videoCreated, false);
  assert.match(out.error, /changed during this call/);
  // The new content has no record, so a continue at the path sends nothing either.
  assert.match((await call(h, "youtube_video_upload_continue", { filePath: file })).error, /No upload of this file's content/);
  assert.equal(chunkPuts(h).length, 1);
});

test("a different file of the same size and modification time put at the path between two chunks supplies no chunk", async () => {
  const h = await harness();
  const file = videoFile(3 * MiB);
  const original = readFileSync(file);
  const replacement = file.replace(/\.mp4$/, "-twin.mp4");
  writeFileSync(replacement, randomBytes(3 * MiB));
  // Whole seconds, so both files carry exactly the same modification time.
  const t = Math.floor(Date.now() / 1000) - 60;
  utimesSync(file, t, t);
  utimesSync(replacement, t, t);
  assert.equal(statSync(replacement).mtimeMs, statSync(file).mtimeMs);
  h.google.onChunk = (n) => {
    if (n === 1) renameSync(replacement, file);
  };
  const out = await call(h, "youtube_video_upload", { ...BASE, filePath: file });
  assert.equal(chunkPuts(h).length, 1, "no chunk was sent after the file was replaced");
  assert.ok(h.google.received.equals(original.subarray(0, MiB)));
  assert.equal(out.state, "in_progress");
  assert.equal(out.videoCreated, false);
  assert.match(out.error, /changed during this call/);
});

test("a record read that does not finish is given up when the call's time runs out, and the call says so", { skip: process.platform === "win32", timeout: 20_000 }, async () => {
  const google = new FakeGoogle();
  const file = videoFile(MiB);
  const key = recordKey(await fileFingerprint(file, MiB));
  // The fingerprint reads leave 200 ms of the call's time.
  const readAt: ReadAt = async (path, position, length) => {
    google.now = 45_000 - 200;
    const { open } = await import("node:fs/promises");
    const fh = await open(path, "r");
    try {
      const buf = Buffer.alloc(length);
      await fh.read(buf, 0, length, position);
      return buf;
    } finally {
      await fh.close();
    }
  };
  const h = await harness(undefined, google, { readAt });
  // A record file that blocks its reader, as a record on storage that
  // stops answering does.
  mkdirSync(h.uploadDir, { recursive: true });
  const fifo = join(h.uploadDir, `${key}.1.json`);
  execFileSync("mkfifo", [fifo]);
  try {
    const out = await call(h, "youtube_video_upload_continue", { filePath: file });
    assert.match(out.error, /time ran out while reading the upload records\. Nothing was sent/);
    assert.equal(google.requests.length, 0);
  } finally {
    // Unblocks the read still waiting in the background.
    writeFileSync(fifo, "");
  }
});

test("starting an upload clears out old records of uploads that ended without a video", async () => {
  const h = await harness();
  const stale = videoFile(MiB);
  await call(h, "youtube_video_upload", { ...BASE, filePath: stale });
  // Make the completed record look like an old abandoned one.
  const [name] = readdirSync(h.uploadDir);
  const path = join(h.uploadDir, name);
  const r = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...r, state: "abandoned", video: undefined, updatedAt: "2029-11-01T00:00:00Z" }));
  h.google.reset();
  await call(h, "youtube_video_upload", { ...BASE, filePath: videoFile(MiB) });
  for (let i = 0; i < 200 && existsSync(path); i++) await new Promise((res) => setTimeout(res, 5));
  assert.ok(!existsSync(path), "the old abandoned record was removed");
  assert.equal(readdirSync(h.uploadDir).length, 1);
});

test("a cancel during a stalled record read ends the call and frees the server for the next upload call", { timeout: 30_000 }, async () => {
  const google = new FakeGoogle();
  const file = videoFile(MiB);
  const key = recordKey(await fileFingerprint(file, MiB));
  const h = await harness(undefined, google);
  mkdirSync(h.uploadDir, { recursive: true });
  const fifo = join(h.uploadDir, `${key}.1.json`);
  execFileSync("mkfifo", [fifo]);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 200);
  try {
    await call(h, "youtube_video_upload_continue", { filePath: file }, ac.signal).catch(() => undefined);
    // The canceled handler must have let go well within the budget, so a
    // continue on other content shortly after is not refused as busy.
    await new Promise((r) => setTimeout(r, 500));
    const other = await call(h, "youtube_video_upload_continue", { filePath: videoFile(MiB) });
    assert.doesNotMatch(JSON.stringify(other), /still running/);
  } finally {
    writeFileSync(fifo, "");
  }
});

test("a playlist add repeated while YouTube's listing still lags reports the item this server added, without a duplicate", async () => {
  const wall = { t: Date.parse("2030-01-01T00:00:00Z") };
  const google = new FakeGoogle();
  google.playlistListLags = true;
  const h = await harness(undefined, google, { wall });
  const args = { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake01" };
  const first = await call(h, "youtube_playlist_add", args);
  assert.equal(first.inserted, true);
  const again = await call(h, "youtube_playlist_add", args);
  assert.equal(again.inserted, false);
  assert.equal(again.alreadyInPlaylist, true);
  assert.equal(again.playlistItemId, "fake-playlist-item-1");
  assert.match(again.note, /does not show it yet/);
  assert.equal(google.requests.filter((r) => r.method === "POST").length, 1, "no duplicate was inserted");

  // Another playlist is not covered by this add.
  const other = await call(h, "youtube_playlist_add", { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake02" });
  assert.equal(other.inserted, true);

  // Past the window, the listing alone decides.
  wall.t += 11 * 60_000;
  const later = await call(h, "youtube_playlist_add", args);
  assert.equal(later.inserted, true);
});

test("a playlist add whose answer was lost holds off a quick retry while the listing lags, then lets the listing decide", async () => {
  const wall = { t: Date.parse("2030-01-01T00:00:00Z") };
  const google = new FakeGoogle();
  google.playlistListLags = true;
  google.playlistInsertAnswerLost = true;
  const h = await harness(undefined, google, { wall });
  const args = { videoId: VIDEO_ID, playlistId: "PLfakefakefakefake01" };
  const first = await call(h, "youtube_playlist_add", args);
  assert.match(first.error, /may or may not have taken effect/);
  google.playlistInsertAnswerLost = false;

  const again = await call(h, "youtube_playlist_add", args);
  assert.equal(again.inserted, false);
  assert.equal(again.mayAlreadyBeInPlaylist, true);
  assert.match(again.note, /answer was lost/);
  assert.equal(google.requests.filter((r) => r.method === "POST").length, 1, "the quick retry inserted nothing");

  // After the short hold, an add that never showed up is made.
  wall.t += 3 * 60_000;
  const later = await call(h, "youtube_playlist_add", args);
  assert.equal(later.inserted, true);
});
