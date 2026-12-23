import { test, after, mock } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";
import { credentialsPath, writeCredentialsAtomic } from "./credentials.js";
import { apiErrorFrom, ruploadPost, ruploadUrl } from "./graph.js";
import { CallBudget, LiveCheck, matchPublishedReel, parseMetaTime, publishSummary, reelAdvice, StatusRead, REEL_MAX_BYTES, ReelRecords, reelRecordDir, validateVideoPath } from "./reels.js";
import { FAKE_TOKEN, FAKE_USER_ID, FAKE_USER_ID_2, FAKE_USERNAME, fakeFetch, RecordedCall, Route } from "./testing.js";

// Drives the Reel and comment tools through an MCP client against a fake
// fetch. Video files are small synthetic files in a temp directory.

const root = mkdtempSync(join(tmpdir(), "instagram-mcp-reels-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

const NOW = new Date("2026-06-25T15:00:00Z");
const DAY = 86_400_000;
const V = "v27.0";
const CONTAINER_ID = "17900000000000101";
const MEDIA_ID = "18000000000000199";
const COMMENT_ID = "17800000000000001";
const VIDEO_URL = "https://example.com/videos/a.mp4";
const COVER_URL = "https://example.com/videos/cover.jpg";
const MEDIA_PATH = `/${V}/${FAKE_USER_ID}/media`;
const PUBLISH_PATH = `/${V}/${FAKE_USER_ID}/media_publish`;
const CONTAINER_PATH = `/${V}/${CONTAINER_ID}`;
const MEDIA_ID_PATH = `/${V}/${MEDIA_ID}`;
const UPLOAD_URL = `https://rupload.facebook.com/ig-api-upload/${V}/${CONTAINER_ID}`;

const allCalls: Array<RecordedCall & { tool: string }> = [];
const allOutputs: string[] = [];

function tokenDir(userId = FAKE_USER_ID): string {
  const dir = join(root, `t${n++}`);
  writeCreds(dir, userId);
  return dir;
}

function writeCreds(dir: string, userId: string | undefined): void {
  writeCredentialsAtomic(credentialsPath(dir, "test"), {
    access_token: FAKE_TOKEN,
    obtained_at: new Date(NOW.getTime() - DAY).toISOString(),
    expires_at: null,
    ...(userId ? { user_id: userId } : {}),
    username: FAKE_USERNAME,
  });
}

function videoFile(size = 4096, ext = ".mp4"): { path: string; bytes: Buffer } {
  const path = join(root, `video${n++}${ext}`);
  const bytes = Buffer.alloc(size);
  for (let i = 0; i < size; i++) bytes[i] = (i * 7 + 3) % 256;
  writeFileSync(path, bytes);
  return { path, bytes };
}

type ReadVideo = (path: string, signal: AbortSignal) => Promise<{ bytes: Buffer; size: number; mtimeMs: number }>;

// Reads a video the way the server does, for tests that wrap the read.
const plainRead: ReadVideo = async (path, signal) => {
  const st = statSync(path);
  return { bytes: await readFile(path, { signal }), size: st.size, mtimeMs: st.mtimeMs };
};

async function harness(route: Route, dir = tokenDir(), opts: { clock?: { now: number }; wall?: { now: Date }; readVideo?: ReadVideo } = {}) {
  const ff = fakeFetch(route);
  const clock = opts.clock ?? { now: 0 };
  const server = createServer({
    slug: "test",
    tokenDir: dir,
    apiVersion: V,
    fetch: ff.fetch,
    now: () => opts.wall?.now ?? NOW,
    clock: () => clock.now,
    sleep: async (ms) => {
      clock.now += ms;
    },
    ...(opts.readVideo ? { readVideo: opts.readVideo as any } : {}),
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(ct);
  const finish = (name: string, res: { content: Array<{ text?: string }>; isError?: boolean }) => {
    const text = res.content.map((c) => c.text ?? "").join("\n");
    allOutputs.push(text);
    allCalls.push(...ff.calls.map((c) => ({ ...c, tool: name })));
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { text, json, calls: [...ff.calls], isError: res.isError === true };
  };
  return {
    client,
    dir,
    async call(name: string, args: Record<string, unknown> = {}) {
      ff.calls.length = 0;
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }>; isError?: boolean };
      return finish(name, res);
    },
    // A call the client cancels; the SDK drops the server's reply.
    async canceled(name: string, args: Record<string, unknown>, signal: AbortSignal) {
      ff.calls.length = 0;
      await assert.rejects(client.callTool({ name, arguments: args }, undefined, { signal }));
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      allCalls.push(...ff.calls.map((c) => ({ ...c, tool: name })));
      return { calls: [...ff.calls] };
    },
    // Calls a handler directly with a cancel signal, to read the result the
    // SDK would drop for a canceled request.
    async direct(name: string, args: Record<string, unknown>, signal: AbortSignal) {
      ff.calls.length = 0;
      const res = await (server as any)._registeredTools[name].handler(args, { signal });
      return finish(name, res);
    },
    close: () => client.close(),
  };
}

type Reply = { status?: number; body: unknown };

// statuses: the status_code each successive status read returns (the last
// repeats). Any reply may be a function, which can throw to simulate a
// network error or wait to simulate a slow request.
function reelRoute(opts: {
  statuses?: Array<string | undefined>;
  create?: Reply;
  upload?: Reply | ((u: URL, c: RecordedCall) => Reply | Promise<Reply>);
  publish?: Reply | (() => Reply);
  details?: Reply;
  recent?: Reply | (() => Reply);
} = {}): Route {
  const statuses = opts.statuses ?? ["FINISHED"];
  let checks = 0;
  return (u, c) => {
    if (c.method === "POST" && u.host === "graph.facebook.com" && u.pathname === MEDIA_PATH) {
      return opts.create ?? { body: { id: CONTAINER_ID, uri: UPLOAD_URL } };
    }
    if (c.method === "POST" && u.host === "rupload.facebook.com") {
      const r = opts.upload ?? { body: { success: true, message: "Upload successful." } };
      return typeof r === "function" ? r(u, c) : r;
    }
    if (c.method === "POST" && u.pathname === PUBLISH_PATH) {
      const r = opts.publish ?? { body: { id: MEDIA_ID } };
      return typeof r === "function" ? r() : r;
    }
    if (c.method === "GET" && u.pathname === CONTAINER_PATH) {
      const status = statuses[Math.min(checks++, statuses.length - 1)];
      return { body: status === undefined ? { id: CONTAINER_ID } : { status_code: status, id: CONTAINER_ID } };
    }
    if (c.method === "GET" && u.pathname === MEDIA_PATH) {
      const r = opts.recent ?? { body: { data: [] } };
      return typeof r === "function" ? r() : r;
    }
    if (c.method === "GET" && u.pathname === MEDIA_ID_PATH) {
      return opts.details ?? { body: { id: MEDIA_ID, permalink: "https://www.instagram.com/reel/AAA/", media_type: "VIDEO", timestamp: "2026-06-25T15:00:00+0000" } };
    }
    return undefined;
  };
}

const sig = (c: RecordedCall) => `${c.method} ${c.url.host === "graph.facebook.com" ? "" : c.url.host}${c.url.pathname}`;
const uploads = (calls: RecordedCall[]) => calls.filter((c) => c.url.host === "rupload.facebook.com");
const creates = (calls: RecordedCall[]) => calls.filter((c) => c.method === "POST" && c.url.pathname === MEDIA_PATH);
const publishes = (calls: RecordedCall[]) => calls.filter((c) => c.method === "POST" && c.url.pathname === PUBLISH_PATH);
const store = (dir: string) => new ReelRecords(reelRecordDir(dir, "test"), () => NOW);
const records = (dir: string) => store(dir).all().reels;
// The publish outcome as the status tool shows it, or undefined if none.
const outcome = (dir: string, id = CONTAINER_ID) => publishSummary(store(dir).get(id)!.publish)?.outcome;
const timeoutError = () => Object.assign(new Error("timed out"), { name: "TimeoutError" });

test("instagram_reel_create from a video_url creates one REELS container with every option, records it and reads its status", async () => {
  const h = await harness(reelRoute({ statuses: ["IN_PROGRESS"] }));
  const { json, calls, isError, text } = await h.call("instagram_reel_create", {
    video_url: VIDEO_URL,
    caption: "Line one\n😀 #tag & a=b",
    cover_url: COVER_URL,
    thumb_offset: 1500,
    share_to_feed: false,
  });
  assert.equal(isError, false, text);
  assert.deepEqual(calls.map(sig), [`POST ${MEDIA_PATH}`, `GET ${CONTAINER_PATH}`]);
  const [create, status] = calls;
  assert.equal(create.url.search, "");
  assert.deepEqual(Object.fromEntries(create.form!), {
    media_type: "REELS",
    video_url: VIDEO_URL,
    caption: "Line one\n😀 #tag & a=b",
    cover_url: COVER_URL,
    thumb_offset: "1500",
    share_to_feed: "false",
    access_token: FAKE_TOKEN,
  });
  assert.equal(status.url.searchParams.get("fields"), "status_code,status");
  assert.equal(json.container_id, CONTAINER_ID);
  assert.equal(json.status_code, "IN_PROGRESS");
  assert.match(json.next, /instagram_reel_status/);
  assert.equal(uploads(calls).length, 0, "a video_url is never fetched or uploaded by this server");
  const [rec] = records(h.dir);
  assert.equal(rec.container_id, CONTAINER_ID);
  assert.equal(rec.account_id, FAKE_USER_ID);
  assert.equal(rec.source, "url");
  await h.close();
});

test("instagram_reel_create from a local file uploads it in one call to the pinned rupload URL, with the token only in the Authorization header", async () => {
  const { path, bytes } = videoFile(5000);
  const h = await harness(reelRoute({ statuses: ["IN_PROGRESS"] }));
  const { json, calls, isError, text } = await h.call("instagram_reel_create", { video_path: path, caption: "Hi" });
  assert.equal(isError, false, text);
  assert.deepEqual(calls.map(sig), [`POST ${MEDIA_PATH}`, `POST rupload.facebook.com/ig-api-upload/${V}/${CONTAINER_ID}`, `GET ${CONTAINER_PATH}`]);
  const [create, upload] = calls;
  assert.deepEqual(Object.fromEntries(create.form!), { media_type: "REELS", upload_type: "resumable", caption: "Hi", access_token: FAKE_TOKEN });
  assert.equal(upload.url.toString(), UPLOAD_URL);
  assert.equal(upload.redirect, "error");
  assert.deepEqual(upload.headers, {
    authorization: `OAuth ${FAKE_TOKEN}`,
    offset: "0",
    file_size: "5000",
    "content-type": "application/octet-stream",
  });
  assert.ok(Buffer.from(upload.bytes!).equals(bytes), "the body is the file, byte for byte");
  assert.equal(json.upload, "complete");
  assert.equal(json.bytes_sent, 5000);
  assert.equal(json.status_code, "IN_PROGRESS");
  const [rec] = records(h.dir);
  assert.equal(rec.upload, "complete");
  assert.equal(rec.video_path, path);
  assert.equal(rec.file_size, 5000);
  await h.close();
});

test("the upload URL is built here: a uri in Meta's create reply pointing elsewhere is never used", async () => {
  const { path } = videoFile();
  const h = await harness(reelRoute({ create: { body: { id: CONTAINER_ID, uri: "https://uploads.example.com/steal" } } }));
  const { calls, isError } = await h.call("instagram_reel_create", { video_path: path });
  assert.equal(isError, false);
  assert.deepEqual(uploads(calls).map((c) => c.url.toString()), [UPLOAD_URL]);
  assert.ok(calls.every((c) => c.url.host === "graph.facebook.com" || c.url.host === "rupload.facebook.com"));
  await h.close();
});

test("a file too slow to send within one call: the upload's timeout is cut to the call's time, the result names the container, and instagram_reel_upload continues it", async () => {
  const { path } = videoFile(6000);
  const clock = { now: 0 };
  let attempt = 0;
  const h = await harness(
    reelRoute({
      statuses: ["IN_PROGRESS"],
      upload: () => {
        attempt++;
        if (attempt === 1) {
          clock.now += 32_000;
          throw timeoutError();
        }
        return { body: { success: true } };
      },
      create: { body: { id: CONTAINER_ID } },
    }),
    tokenDir(),
    { clock }
  );
  // The upload may use all of the 45 s but the 3 s kept for the status read
  // and the result.
  const first = await h.call("instagram_reel_create", { video_path: path });
  assert.equal(first.isError, true);
  assert.match(first.json.error, /no response within 42s/);
  assert.equal(first.json.container_id, CONTAINER_ID);
  assert.equal(first.json.upload, "incomplete");
  assert.match(first.json.error, new RegExp(`continue with instagram_reel_upload \\(container_id ${CONTAINER_ID}`));
  assert.match(first.json.error, /not published; nothing is public/);
  assert.equal(records(h.dir)[0].upload, "incomplete");

  // The status tool says the same.
  const status = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
  assert.equal(status.json.status_code, "IN_PROGRESS");
  assert.match(status.json.meaning, /upload from this server did not finish/);
  assert.equal(status.json.recorded.upload, "incomplete");

  clock.now = 1_000_000;
  const next = await h.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path });
  assert.equal(next.isError, false, next.text);
  assert.deepEqual(next.calls.map(sig), [`GET ${CONTAINER_PATH}`, `POST rupload.facebook.com/ig-api-upload/${V}/${CONTAINER_ID}`, `GET ${CONTAINER_PATH}`]);
  assert.equal(next.json.upload, "complete");
  assert.equal(records(h.dir)[0].upload, "complete");
  assert.equal(creates(next.calls).length, 0, "continuing never creates a second container");
  await h.close();
});

test("the upload timeout shrinks with time already spent, and a call with no time left for it sends nothing more", async () => {
  const { path } = videoFile();
  const clock = { now: 0 };
  const route = reelRoute({ upload: () => { throw timeoutError(); } });
  const h = await harness(
    (u, c) => {
      if (c.method === "POST" && u.pathname === MEDIA_PATH) clock.now += 30_000;
      return route(u, c);
    },
    tokenDir(),
    { clock }
  );
  const r1 = await h.call("instagram_reel_create", { video_path: path });
  assert.match(r1.json.error, /no response within 12s/);

  clock.now = 0;
  const slow = await harness(
    (u, c) => {
      if (c.method === "POST" && u.pathname === MEDIA_PATH) clock.now += 41_000;
      return route(u, c);
    },
    tokenDir(),
    { clock }
  );
  const r2 = await slow.call("instagram_reel_create", { video_path: path });
  assert.equal(r2.isError, true);
  assert.equal(uploads(r2.calls).length, 0);
  assert.equal(r2.json.upload, "not started");
  assert.match(r2.json.error, /time ran out before the upload could start/);
  assert.equal(records(slow.dir)[0].upload, "not started");
  await h.close();
  await slow.close();
});

test("a network error mid-upload leaves a named, incomplete container that the next call continues, from a given offset", async () => {
  const { path, bytes } = videoFile(3000);
  let attempt = 0;
  const h = await harness(
    reelRoute({
      statuses: [undefined],
      upload: () => {
        attempt++;
        if (attempt === 1) throw new TypeError(`fetch failed: socket hang up (Authorization: OAuth ${FAKE_TOKEN})`);
        return { body: { success: true } };
      },
    })
  );
  const first = await h.call("instagram_reel_create", { video_path: path });
  assert.equal(first.isError, true);
  assert.match(first.json.error, /Network error calling rupload\.facebook\.com: fetch failed: socket hang up/);
  assert.ok(!first.text.includes(FAKE_TOKEN), "the echoed Authorization header is redacted");
  assert.equal(first.json.container_id, CONTAINER_ID);

  const next = await h.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path, offset: 1000 });
  assert.equal(next.isError, false, next.text);
  const [upload] = uploads(next.calls);
  assert.equal(upload.headers?.offset, "1000");
  assert.equal(upload.headers?.file_size, "3000");
  assert.ok(Buffer.from(upload.bytes!).equals(bytes.subarray(1000)));
  assert.equal(next.json.bytes_sent, 2000);

  // Done means done: a further continue is refused before any request.
  const again = await h.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path });
  assert.equal(again.isError, true);
  assert.match(again.json.error, /already finished/);
  assert.equal(again.calls.length, 0);
  await h.close();
});

test("instagram_reel_upload refuses before uploading: a FINISHED, ERROR or EXPIRED container, a changed file, another file, an unknown container", async () => {
  for (const [status, error] of [
    ["FINISHED", /already FINISHED: Meta has the whole video/],
    ["ERROR", /status ERROR, so nothing was uploaded/],
    ["EXPIRED", /status EXPIRED, so nothing was uploaded/],
    ["PUBLISHED", /status PUBLISHED, so nothing was uploaded/],
  ] as Array<[string, RegExp]>) {
    const { path } = videoFile();
    const h = await harness(reelRoute({ statuses: [status], upload: () => { throw timeoutError(); } }));
    await h.call("instagram_reel_create", { video_path: path });
    const r = await h.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path });
    assert.equal(r.isError, true, status);
    assert.match(r.json.error, error);
    assert.equal(uploads(r.calls).length, 0, status);
    await h.close();
  }

  const { path } = videoFile();
  const h = await harness(reelRoute({ upload: () => { throw timeoutError(); } }));
  await h.call("instagram_reel_create", { video_path: path });
  const other = videoFile().path;
  const r1 = await h.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: other });
  assert.match(r1.json.error, /created for a different file/);
  assert.equal(r1.calls.length, 0);
  utimesSync(path, new Date(NOW.getTime() + 5_000), new Date(NOW.getTime() + 5_000));
  const r2 = await h.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path });
  assert.match(r2.json.error, /changed after container/);
  assert.equal(r2.calls.length, 0);
  const r3 = await h.call("instagram_reel_upload", { container_id: "17900000000000999", video_path: path });
  assert.match(r3.json.error, /has no record on this server/);
  assert.equal(r3.calls.length, 0);
  await h.close();
});

test("a cancel during the upload aborts it; the container stays recorded and listed, and the upload can be continued", async () => {
  const { path } = videoFile();
  const ac = new AbortController();
  let attempt = 0;
  const h = await harness(
    reelRoute({
      statuses: ["IN_PROGRESS"],
      upload: (_u, c) => {
        attempt++;
        if (attempt > 1) return { body: { success: true } };
        return new Promise<Reply>((_, reject) => {
          c.signal!.addEventListener("abort", () => reject(Object.assign(new Error("This operation was aborted"), { name: "AbortError" })));
          ac.abort();
        });
      },
    })
  );
  const r = await h.direct("instagram_reel_create", { video_path: path }, ac.signal);
  assert.equal(r.isError, true);
  assert.match(r.json.error, /canceled during the upload/);
  assert.equal(r.json.container_id, CONTAINER_ID);
  assert.equal(r.json.upload, "incomplete");
  assert.equal(r.calls.filter((c) => c.url.pathname === CONTAINER_PATH).length, 0, "nothing is sent after the cancel");

  // A client that never saw that result finds the container by listing.
  const list = await h.call("instagram_reel_status");
  assert.equal(list.isError, false);
  assert.equal(list.calls.length, 0, "listing reads only this server's records");
  assert.deepEqual(list.json.reels.map((x: any) => [x.container_id, x.upload]), [[CONTAINER_ID, "incomplete"]]);
  assert.equal(list.json.reels[0].expires_at, new Date(NOW.getTime() + DAY).toISOString());

  const next = await h.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path });
  assert.equal(next.isError, false, next.text);
  await h.close();
});

test("a cancel through the MCP client: before anything is sent nothing is created; mid-upload the container is still listed", async () => {
  {
    const ac = new AbortController();
    ac.abort();
    const h = await harness(reelRoute());
    const r = await h.direct("instagram_reel_create", { video_url: VIDEO_URL }, ac.signal);
    assert.equal(r.calls.length, 0);
    assert.match(r.json.error, /canceled before anything was sent, so nothing was created/);
    await h.close();
  }
  {
    const { path } = videoFile();
    const ac = new AbortController();
    const h = await harness(
      reelRoute({
        upload: (_u, c) =>
          new Promise<Reply>((_, reject) => {
            c.signal!.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })));
            ac.abort();
          }),
      })
    );
    const { calls } = await h.canceled("instagram_reel_create", { video_path: path }, ac.signal);
    assert.equal(uploads(calls).length, 1);
    const list = await h.call("instagram_reel_status");
    assert.deepEqual(list.json.reels.map((x: any) => x.container_id), [CONTAINER_ID]);
    assert.equal(list.json.reels[0].upload, "incomplete");
    await h.close();
  }
});

test("a create that fails says whether a container may exist; a Meta error reply means none was created", async () => {
  const h1 = await harness(reelRoute({ create: { status: 400, body: { error: { message: "Invalid parameter", code: 100 } } } }));
  const r1 = await h1.call("instagram_reel_create", { video_url: VIDEO_URL });
  assert.match(r1.json.error, /failed, so nothing was created/);
  await h1.close();
  const h2 = await harness((u, c) => (c.method === "POST" ? (() => { throw timeoutError(); })() : undefined));
  const r2 = await h2.call("instagram_reel_create", { video_url: VIDEO_URL });
  assert.match(r2.json.error, /If Meta created a container anyway, its id is unknown here: it is not public, this server will never publish it/);
  await h2.close();
});

test("instagram_reel_status reports in-progress, finished, errored, expired and published containers with what to do next", async () => {
  const cases: Array<[string | undefined, RegExp, RegExp]> = [
    ["IN_PROGRESS", /^IN_PROGRESS$/, /still processing.*about a minute/],
    ["FINISHED", /^FINISHED$/, /Ready to publish with instagram_publish_reel/],
    ["ERROR", /^ERROR$/, /could not process the video.*create a new Reel/],
    ["EXPIRED", /^EXPIRED$/, /not published within 24 hours/],
    ["PUBLISHED", /^PUBLISHED$/, /Published\. It cannot be published again/],
    ["SOMETHING_NEW", /^"SOMETHING_NEW"$/, /no recognized status/],
  ];
  for (const [status, shown, meaning] of cases) {
    const h = await harness((u, c) => {
      if (c.method === "GET" && u.pathname === CONTAINER_PATH) return { body: { status_code: status, status: status === "ERROR" ? "Error: 2207026" : "ok" } };
      return reelRoute()(u, c);
    });
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    const r = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
    assert.equal(r.isError, false, r.text);
    // No caption, so no recent-media search.
    assert.deepEqual(r.calls.map(sig), [`GET ${CONTAINER_PATH}`]);
    assert.match(r.json.status_code, shown);
    assert.match(r.json.meaning, meaning);
    if (status === "ERROR") assert.equal(r.json.status, "Error: 2207026");
    assert.equal(r.json.recorded.source, "video_url");
    await h.close();
  }
  // A container this server has no record of is still read, with a note.
  const h = await harness((u) => (u.pathname === `/${V}/17900000000000999` ? { body: { status_code: "FINISHED" } } : undefined));
  const r = await h.call("instagram_reel_status", { container_id: "17900000000000999" });
  assert.equal(r.isError, false);
  assert.match(r.json.note, /no record of this container, so instagram_publish_reel will refuse it/);
  await h.close();
});

test("instagram_publish_reel publishes a FINISHED container once, records it, and refuses any later publish of it before any request", async () => {
  const h = await harness(reelRoute({ statuses: ["IN_PROGRESS", "FINISHED"] }));
  await h.call("instagram_reel_create", { video_url: VIDEO_URL });
  const { json, calls, isError, text } = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.equal(isError, false, text);
  assert.deepEqual(calls.map(sig), [`GET ${CONTAINER_PATH}`, `POST ${PUBLISH_PATH}`, `GET ${MEDIA_ID_PATH}`]);
  assert.deepEqual(Object.fromEntries(calls[1].form!), { creation_id: CONTAINER_ID, access_token: FAKE_TOKEN });
  assert.equal(json.published, true);
  assert.equal(json.media_id, MEDIA_ID);
  assert.equal(json.permalink, "https://www.instagram.com/reel/AAA/");
  assert.equal(records(h.dir)[0].publish.published?.media_id, MEDIA_ID);

  const again = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.equal(again.isError, true);
  assert.match(again.json.error, new RegExp(`Container ${CONTAINER_ID} was already published as media ${MEDIA_ID}`));
  assert.equal(again.calls.length, 0);
  await h.close();
});

test("instagram_publish_reel refuses an unfinished container, and says so", async () => {
  for (const [status, error] of [
    ["IN_PROGRESS", /not finished yet \(status IN_PROGRESS\), so it was not published.*about a minute/],
    ["ERROR", /status ERROR, so it was not published/],
    ["EXPIRED", /status EXPIRED, so it was not published/],
    [undefined, /status none, so it was not published/],
  ] as Array<[string | undefined, RegExp]>) {
    const h = await harness(reelRoute({ statuses: [status] }));
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    const r = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.equal(r.isError, true);
    assert.match(r.json.error, error);
    assert.equal(publishes(r.calls).length, 0, String(status));
    assert.equal(outcome(h.dir), undefined, "a refused publish leaves nothing recorded");
    await h.close();
  }
});

test("instagram_publish_reel refuses a container Meta reports PUBLISHED, one from another account, and one this server did not create", async () => {
  {
    const h = await harness(reelRoute({ statuses: ["IN_PROGRESS", "PUBLISHED"] }));
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    const r = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.match(r.json.error, /already published \(status PUBLISHED\), so nothing was sent/);
    assert.equal(publishes(r.calls).length, 0);
    await h.close();
  }
  {
    const h = await harness(reelRoute());
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    writeCreds(h.dir, FAKE_USER_ID_2);
    for (const dry_run of [false, true]) {
      const r = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID, dry_run });
      assert.equal(r.isError, true);
      assert.match(r.json.error, new RegExp(`belongs to another account: it was created on Instagram account id ${FAKE_USER_ID}, not the account this server now uses \\(id ${FAKE_USER_ID_2}\\)`));
      assert.equal(r.calls.length, 0);
    }
    const s = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
    assert.match(s.json.note, /created on Instagram account id .* so instagram_publish_reel will refuse it/);
    // Without a recorded account id, the lookup decides.
    writeCreds(h.dir, undefined);
    const lookup = await harness(
      (u, c) => (u.pathname === `/${V}/me/assigned_instagram_accounts` ? { body: { data: [{ id: FAKE_USER_ID_2, username: "other" }] } } : reelRoute()(u, c)),
      h.dir
    );
    const r = await lookup.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.match(r.json.error, /belongs to another account/);
    assert.equal(publishes(r.calls).length, 0);
    assert.equal(r.calls.filter((c) => c.url.pathname === CONTAINER_PATH).length, 0);
    await lookup.close();
    await h.close();
  }
  {
    const h = await harness(reelRoute());
    const r = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.match(r.json.error, /has no record on this server.*cannot be confirmed to belong to this account/);
    assert.equal(r.calls.length, 0);
    await h.close();
  }
});

test("a media_publish response not on the allowlist never re-enables publishing: a retry, a later call and an early status check send no second request", async () => {
  // Meta error objects with transient or non-publishing codes, an allowlisted
  // code with the wrong status or subcode, a 5xx, a non-Meta 4xx, a timeout
  // and a network error.
  const metaError = (status: number, code: number, subcode?: number) => ({
    status,
    body: { error: { message: `Something went wrong ${FAKE_TOKEN}`, code, ...(subcode !== undefined ? { error_subcode: subcode } : {}) } },
  });
  for (const publish of [
    metaError(400, 1),
    metaError(400, 2),
    metaError(400, -1, 2207001),
    metaError(400, -2, 2207003),
    metaError(400, 24, 2207008),
    metaError(400, 4),
    metaError(400, 190),
    metaError(400, 9007),
    metaError(403, 9007, 2207027),
    metaError(500, 9007, 2207027),
    metaError(500, 2),
    { status: 400, body: "<html>Bad request</html>" },
    () => {
      throw timeoutError();
    },
    () => {
      throw new TypeError("fetch failed: socket hang up");
    },
  ] as Array<Reply | (() => Reply)>) {
    const label = typeof publish === "function" ? String(publish) : JSON.stringify(publish).slice(0, 80);
    const h = await harness(reelRoute({ statuses: ["IN_PROGRESS", "FINISHED"], publish }));
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    const r1 = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.match(r1.json.error, /Publish outcome unknown/, label);
    assert.match(r1.json.error, /will never publish container \d+ again.*after about 10 minutes, check the account in the Instagram app before creating a new Reel\. Never republish this container\./);
    assert.doesNotMatch(r1.json.error, /before trying again/);
    assert.ok(!r1.text.includes(FAKE_TOKEN));
    assert.equal(publishes(r1.calls).length, 1);
    const r2 = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.match(r2.json.error, /already sent .* outcome is unknown/, label);
    assert.equal(r2.calls.length, 0);
    // A FINISHED status cannot confirm that nothing was published.
    const st = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
    assert.match(st.json.meaning, /^A Reel with this caption may already be out: a publish request for this container was sent at .* and its outcome is unknown\. Meta reports status FINISHED for this container.*Never republish this container\.$/);
    const r3 = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.equal(publishes(r3.calls).length, 0, label);
    assert.equal(outcome(h.dir), "unknown");
    await h.close();
  }
});

test("instagram_reel_status writes nothing: PUBLISHED is reported, not recorded; FINISHED, however long after, never reopens publishing", async () => {
  const wall = { now: NOW };
  {
    let statuses = ["FINISHED"];
    const route = reelRoute({ publish: () => { throw timeoutError(); } });
    const h = await harness(
      (u, c) => (c.method === "GET" && u.pathname === CONTAINER_PATH ? { body: { status_code: statuses[0], id: CONTAINER_ID } } : route(u, c)),
      tokenDir(),
      { wall }
    );
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    statuses = ["PUBLISHED"];
    const before = readdirSync(reelRecordDir(h.dir, "test")).sort();
    const st = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
    assert.match(st.json.meaning, /Meta reports this container PUBLISHED, so the Reel is live\. Do not post it again/);
    assert.equal(st.json.recorded.publish.outcome, "unknown");
    assert.deepEqual(readdirSync(reelRecordDir(h.dir, "test")).sort(), before);
    statuses = ["FINISHED"];
    const again = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.match(again.json.error, /outcome is unknown/);
    assert.equal(again.calls.length, 0);
    await h.close();
  }
  {
    wall.now = NOW;
    let sent = 0;
    const h = await harness(reelRoute({ statuses: ["FINISHED"], publish: () => { if (sent++ === 0) throw timeoutError(); return { body: { id: MEDIA_ID } }; } }), tokenDir(), { wall });
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    for (const minutes of [1, 5, 60, 23 * 60]) {
      wall.now = new Date(NOW.getTime() + minutes * 60_000);
      const st = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
      assert.match(st.json.meaning, /outcome is unknown.*Do not create a new Reel with this caption yet: call instagram_reel_status again, and if Meta's status is not PUBLISHED and no Reel with this caption shows after about 10 minutes, check the account in the Instagram app before posting it\. Never republish this container\.$/, `${minutes} min`);
      assert.equal(st.json.recorded.publish.outcome, "unknown");
      const p = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
      assert.equal(p.isError, true, `${minutes} min`);
      assert.match(p.json.error, /never sends another publish request for a container unless Meta refused/);
      assert.equal(publishes(p.calls).length, 0, `${minutes} min`);
    }
    assert.equal(sent, 1);
    await h.close();
  }
});

test("matchPublishedReel finds the Reel by caption and time: line endings and outer spaces ignored, other types, earlier posts and other captions not", () => {
  const created = "2026-12-29T17:00:00.000Z";
  const reel = (id: string, timestamp: string, caption?: string, type = "REELS") => ({ id, timestamp, media_product_type: type, permalink: `https://www.instagram.com/reel/${id}/`, ...(caption !== undefined ? { caption } : {}) });
  const media = [
    reel("5", "2026-12-29T17:20:00+0000", "Line one\r\nline two  "),
    reel("4", "2026-12-29T17:10:00+0000", "Line one\nline two"),
    reel("3", "2026-12-29T17:10:00+0000", "Line one\nline two", "FEED"),
    reel("2", "2026-12-29T16:56:00+0000", "Line one\nline two"),
    reel("1", "2026-12-29T16:50:00+0000", "Line one\nline two"),
    reel("6", "2026-12-29T17:30:00+0000", "Line one, line two"),
    reel("7", "2026-12-29T17:40:00+0000"),
    { id: 8, timestamp: "2026-12-29T17:40:00+0000", media_product_type: "REELS", caption: "Line one\nline two" },
  ];
  // After creation first, oldest first; within 5 minutes before creation (clock differences) after them; 10 minutes before not at all.
  assert.deepEqual(matchPublishedReel(media, "Line one\nline two", created).map((m) => m.media_id), ["4", "5", "2"]);
  assert.deepEqual(matchPublishedReel(media, "", created).map((m) => m.media_id), ["7"]);
  assert.deepEqual(matchPublishedReel(media, "Something else", created), []);
  assert.deepEqual(matchPublishedReel(media, "Line one\nline two", "not a date"), []);
  assert.equal(parseMetaTime("2026-12-15T17:01:24+0000"), Date.parse("2026-12-15T17:01:24Z"));
  assert.equal(parseMetaTime("2026-12-15T09:01:24-0800"), Date.parse("2026-12-15T17:01:24Z"));
  assert.equal(parseMetaTime("yesterday"), undefined);
});

const LIVE = { id: "18000000000000300", caption: "Dr. Example's take\n#tag", timestamp: "2026-06-25T15:00:40+0000", media_product_type: "REELS", permalink: "https://www.instagram.com/reel/LIVE/" };

// A harness whose container status can be changed between calls.
async function liveHarness(recent: Reply | (() => Reply), publish: Reply | (() => Reply) = () => { throw timeoutError(); }) {
  const state = { status: "FINISHED" as string | undefined, statusFails: false };
  const route = reelRoute({ publish, recent });
  const h = await harness((u, c) => {
    if (c.method === "GET" && /^\/v27\.0\/179\d+$/.test(u.pathname)) {
      if (state.statusFails) return { status: 500, body: { error: { message: "Service unavailable", code: 2 } } };
      return { body: state.status === undefined ? { id: CONTAINER_ID } : { status_code: state.status, id: CONTAINER_ID } };
    }
    return route(u, c);
  });
  return { h, state };
}

test("after a lost publish result, every status call reports the live Reel the same way, whatever Meta's status, and writes nothing", async () => {
  const { h, state } = await liveHarness({ body: { data: [LIVE, { id: "18000000000000301", caption: "older", timestamp: "2026-06-20T15:00:40+0000", media_product_type: "REELS" }] } });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  const p = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.match(p.json.error, /Publish outcome unknown/);
  const dir = reelRecordDir(h.dir, "test");
  const files = readdirSync(dir).sort();
  const meanings = new Set<string>();
  for (const status of ["FINISHED", "EXPIRED", "ERROR", "IN_PROGRESS", "PUBLISHED", undefined, "FINISHED", "EXPIRED"]) {
    state.status = status;
    const st = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
    assert.equal(st.isError, false, st.text);
    const list = st.calls.find((c) => c.url.pathname === MEDIA_PATH)!;
    assert.equal(list.method, "GET");
    assert.equal(list.url.searchParams.get("fields"), "id,caption,timestamp,permalink,media_product_type");
    assert.equal(list.url.searchParams.get("since"), String(Math.floor(NOW.getTime() / 1000) - 300));
    assert.equal(st.json.meaning, `A Reel with this caption is live: https://www.instagram.com/reel/LIVE/ (published ${LIVE.timestamp}). Do not post it again.`, String(status));
    assert.deepEqual(st.json.live_check.matches.map((m: any) => m.media_id), ["18000000000000300"]);
    assert.doesNotMatch(st.text, /[Cc]reat(e|ing) a new Reel|outcome is unknown/, String(status));
    assert.equal(st.json.recorded.publish.outcome, "unknown");
    meanings.add(st.json.meaning);
  }
  assert.equal(meanings.size, 1);
  assert.deepEqual(readdirSync(dir).sort(), files, "the status tool wrote nothing");
  const again = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.equal(publishes(again.calls).length, 0);
  await h.close();
});

test("when no Reel with the caption shows yet, or recent media cannot be read, the advice never invites a repost and nothing is published", async () => {
  for (const [recent, checked, text] of [
    [{ body: { data: [{ ...LIVE, caption: "another caption" }] } }, true, /no Reel with this caption shows in the account's recent media yet\. /],
    [{ body: { data: Array.from({ length: 50 }, (_, i) => ({ id: `1800000000000${1000 + i}`, caption: "x", timestamp: "2026-06-25T15:00:40+0000", media_product_type: "REELS" })), paging: { next: "https://graph.facebook.com/v27.0/x/media?after=1" } } }, true, /only the newest posts were checked/],
    [{ status: 500, body: { error: { message: "Service unavailable", code: 2 } } }, false, /recent media could not be checked \(recent media could not be read/],
  ] as const) {
    let sent = 0;
    const { h } = await liveHarness(recent, () => { sent++; throw timeoutError(); });
    await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
    await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    const st = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
    assert.equal(st.isError, false, st.text);
    assert.equal(st.json.live_check.checked, checked);
    assert.match(st.json.meaning, text);
    assert.match(st.json.meaning, /Do not create a new Reel with this caption yet: call instagram_reel_status again, and if Meta's status is not PUBLISHED and no Reel with this caption shows after about 10 minutes, check the account in the Instagram app before posting it\. Never republish this container\.$/);
    const p = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.equal(publishes(p.calls).length, 0);
    assert.equal(sent, 1);
    await h.close();
  }
});

test("the status read and the media read are independent: one failing does not hide the other", async () => {
  const { h, state } = await liveHarness({ body: { data: [LIVE] } });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  state.statusFails = true;
  const st = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
  assert.equal(st.isError, false, st.text);
  assert.equal(st.json.status_code, "not read");
  assert.match(st.json.meaning, /^A Reel with this caption is live/);
  await h.close();
  const failing = await liveHarness({ status: 500, body: { error: { message: "Service unavailable", code: 2 } } });
  await failing.h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  failing.state.status = "IN_PROGRESS";
  const st2 = await failing.h.call("instagram_reel_status", { container_id: CONTAINER_ID });
  assert.equal(st2.json.status_code, "IN_PROGRESS");
  assert.match(st2.json.meaning, /still processing/);
  assert.equal(st2.json.live_check.checked, false);
  await failing.h.close();
});

test("a retry container shows the first container's Reel: the search starts at the earliest container with the same caption", async () => {
  const B = "17900000000000777";
  const { h } = await liveHarness({ body: { data: [{ ...LIVE, timestamp: "2026-06-25T15:01:00+0000" }] } });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  // B is created an hour after the first container, with the same caption (outer spaces aside).
  store(h.dir).add({ container_id: B, account_id: FAKE_USER_ID, created_at: new Date(NOW.getTime() + 60 * 60_000).toISOString(), source: "url", caption: ` ${LIVE.caption} ` });
  for (const id of [B, CONTAINER_ID, B]) {
    const r = await h.call("instagram_reel_status", { container_id: id });
    assert.equal(r.calls.find((c) => c.url.pathname === MEDIA_PATH)!.url.searchParams.get("since"), String(Math.floor(NOW.getTime() / 1000) - 300), id);
    assert.match(r.json.meaning, /^A Reel with this caption is live: https:\/\/www\.instagram\.com\/reel\/LIVE\//, id);
  }
  await h.close();
});

test("a retry container is not called ready while an earlier container with the same caption has an unknown outcome", async () => {
  const B = "17900000000000777";
  const { h } = await liveHarness({ body: { data: [] } });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  store(h.dir).add({ container_id: B, account_id: FAKE_USER_ID, created_at: new Date(NOW.getTime() + 2 * 60_000).toISOString(), source: "url", caption: LIVE.caption });
  const r = await h.call("instagram_reel_status", { container_id: B });
  assert.match(r.json.meaning, new RegExp(`^A Reel with this caption may already be out: a publish request for container ${CONTAINER_ID}, with the same caption, was sent at .* and its outcome is unknown\\. .*Do not publish this container or create a new Reel with this caption yet: .* before posting it\\.$`));
  assert.doesNotMatch(r.json.meaning, /Ready to publish/);
  await h.close();
});

test("on a container that cannot be published, the same-caption warning names only creating a new Reel", async () => {
  const B = "17900000000000777";
  const { h, state } = await liveHarness({ body: { data: [] } });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  store(h.dir).add({ container_id: B, account_id: FAKE_USER_ID, created_at: new Date(NOW.getTime() + 2 * 60_000).toISOString(), source: "url", caption: LIVE.caption });
  for (const status of ["EXPIRED", "ERROR", "PUBLISHED", "IN_PROGRESS"]) {
    state.status = status;
    const r = await h.call("instagram_reel_status", { container_id: B });
    assert.match(r.json.meaning, /^A Reel with this caption may already be out: .*Do not create a new Reel with this caption yet: .* before posting it\.$/, status);
    // One verdict: neither the status's own "create a new Reel" nor "publish this container".
    assert.doesNotMatch(r.json.meaning, /[Cc]reate a new Reel\.|publish this container|can no longer be published|cannot be published/, status);
  }
  await h.close();
});

test("a retry container whose same-caption predecessor was published from its own reply is told so, not just ready", async () => {
  const B = "17900000000000777";
  const { h, state } = await liveHarness({ body: { data: [] } }, { body: { id: "18000000000000555" } });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  const p = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.equal(p.isError, false, p.text);
  store(h.dir).add({ container_id: B, account_id: FAKE_USER_ID, created_at: new Date(NOW.getTime() + 2 * 60_000).toISOString(), source: "url", caption: LIVE.caption });
  for (const [status, tail] of [["FINISHED", /Do not publish this container or create a new Reel with this caption\.$/], ["EXPIRED", /Do not create a new Reel with this caption\.$/], ["ERROR", /Do not create a new Reel with this caption\.$/]] as const) {
    state.status = status;
    const r = await h.call("instagram_reel_status", { container_id: B });
    assert.match(r.json.meaning, new RegExp(`^A Reel with this caption was already published by container ${CONTAINER_ID} as media 18000000000000555, even if it does not show in recent media yet\\.`), status);
    // The status's own "create a new Reel" is left out, so nothing contradicts the verdict.
    assert.doesNotMatch(r.json.meaning, /[Cc]reate a new Reel\.|It cannot be published; create/, status);
    assert.match(r.json.meaning, tail, status);
    assert.notEqual(r.json.meaning, "Ready to publish with instagram_publish_reel.");
  }
  await h.close();
});

test("a container whose own publish outcome is unknown still reports a same-caption container that was published, and a damaged record", async () => {
  const B = "17900000000000777";
  let n = 0;
  const { h, state } = await liveHarness({ body: { data: [] } }, () => (n++ === 0 ? { body: { id: "18000000000000555" } } : (() => { throw timeoutError(); })()));
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  assert.equal((await h.call("instagram_publish_reel", { container_id: CONTAINER_ID })).isError, false);
  store(h.dir).add({ container_id: B, account_id: FAKE_USER_ID, created_at: new Date(NOW.getTime() + 2 * 60_000).toISOString(), source: "url", caption: LIVE.caption });
  const pb = await h.call("instagram_publish_reel", { container_id: B });
  assert.match(pb.json.error, /Publish outcome unknown/);
  state.status = "FINISHED";
  const r = await h.call("instagram_reel_status", { container_id: B });
  assert.match(r.json.meaning, new RegExp(`^A Reel with this caption was already published by container ${CONTAINER_ID} as media 18000000000000555.*Do not create a new Reel with this caption\\. Never republish this container\\.$`));
  assert.doesNotMatch(r.json.meaning, /before posting it|outcome is unknown/);
  await h.close();

  const d = await liveHarness({ body: { data: [] } });
  await d.h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  await d.h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  writeFileSync(join(reelRecordDir(d.h.dir, "test"), "17900000000000888.json"), "{damaged", { mode: 0o600 });
  const r2 = await d.h.call("instagram_reel_status", { container_id: CONTAINER_ID });
  assert.match(r2.json.meaning, /^A Reel with this caption may already be out: a publish request for this container was sent at .* and its outcome is unknown; the Reel record 17900000000000888\.json could not be read/);
  await d.h.close();
});

test("an unreadable Reel record counts as a possible same-caption publish with an unknown outcome, never silence", async () => {
  const B = "17900000000000777";
  const { h } = await liveHarness({ body: { data: [] } });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  const dir = reelRecordDir(h.dir, "test");
  writeFileSync(join(dir, "17900000000000888.json"), "{damaged", { mode: 0o600 });
  store(h.dir).add({ container_id: B, account_id: FAKE_USER_ID, created_at: new Date(NOW.getTime() + 2 * 60_000).toISOString(), source: "url", caption: LIVE.caption });
  const r = await h.call("instagram_reel_status", { container_id: B });
  assert.match(r.json.meaning, /^A Reel with this caption may already be out: the Reel record 17900000000000888\.json could not be read, so a container with this caption whose outcome is unknown cannot be ruled out\. .*Do not publish this container or create a new Reel with this caption yet/);
  await h.close();
});

test("when both the status and the media list fail, the call is an error and keeps the save-token command", async () => {
  const route = reelRoute({ publish: () => { throw timeoutError(); } });
  let fail = false;
  const h = await harness((u, c) => {
    if (fail && c.method === "GET" && (u.pathname === CONTAINER_PATH || u.pathname === MEDIA_PATH)) {
      return { status: 400, body: { error: { message: "Error validating access token", code: 190 } } };
    }
    return route(u, c);
  });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  fail = true;
  const r = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
  assert.equal(r.isError, true, r.text);
  assert.match(r.json.error, /Could not read the status of container/);
  assert.match(r.json.error, /save-token --slug test/);
  await h.close();
});

test("a blocked container recorded on another account is not called ready to publish", async () => {
  const { h, state } = await liveHarness({ body: { data: [] } });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  const file = join(reelRecordDir(h.dir, "test"), `${CONTAINER_ID}.json`);
  const rec = JSON.parse(readFileSync(file, "utf-8"));
  rec.account_id = FAKE_USER_ID_2;
  writeFileSync(file, JSON.stringify(rec));
  state.status = "FINISHED";
  const r = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
  assert.match(r.json.meaning, /outcome is unknown/);
  assert.doesNotMatch(r.json.meaning, /Ready to publish/);
  await h.close();
});

test("several Reels with the caption are all listed, the earliest first", async () => {
  const { h } = await liveHarness({ body: { data: [
    { ...LIVE, id: "18000000000000302", timestamp: "2026-06-25T15:05:00+0000", permalink: "https://www.instagram.com/reel/TWO/" },
    { ...LIVE, id: "18000000000000301", timestamp: "2026-06-25T15:01:00+0000", permalink: "https://www.instagram.com/reel/ONE/" },
  ] } });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL, caption: LIVE.caption });
  const st = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
  assert.deepEqual(st.json.live_check.matches.map((m: any) => m.media_id), ["18000000000000301", "18000000000000302"]);
  assert.match(st.json.meaning, /live: https:\/\/www\.instagram\.com\/reel\/ONE\/ .*, and 1 more with the same caption: https:\/\/www\.instagram\.com\/reel\/TWO\/\. Do not post it again\./);
  await h.close();
});

test("a record without a stored caption, or with an empty one, is not searched", async () => {
  for (const caption of [undefined, ""]) {
    const { h } = await liveHarness({ body: { data: [{ ...LIVE, caption: undefined }] } });
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    const file = join(reelRecordDir(h.dir, "test"), `${CONTAINER_ID}.json`);
    const rec = JSON.parse(readFileSync(file, "utf-8"));
    if (caption === undefined) delete rec.caption;
    writeFileSync(file, JSON.stringify(rec));
    await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    const r = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
    assert.equal(r.json.live_check.checked, false);
    assert.equal(r.calls.some((c) => c.url.pathname === MEDIA_PATH), false);
    assert.match(r.json.meaning, /outcome is unknown/);
    await h.close();
  }
});

test("reelAdvice: the same facts give the same words; a live Reel outranks everything", () => {
  const unknown = { attempt: { n: 1, sent_at: "2026-06-25T15:00:00.000Z" } };
  const live: LiveCheck = { checked: true, matches: [{ media_id: "1", timestamp: "t", permalink: "https://x/1" }], more: false };
  const none: LiveCheck = { checked: true, matches: [], more: false };
  for (const p of [{}, unknown, { published: { at: "t", media_id: "9" } }]) {
    for (const status of [{ read: true, code: "FINISHED" }, { read: true, code: "EXPIRED" }, { read: false, reason: "x" }] as StatusRead[]) {
      assert.equal(reelAdvice(p, status, live, "L"), "A Reel with this caption is live: https://x/1 (published t). Do not post it again.");
    }
  }
  assert.equal(reelAdvice({ published: { at: "t", media_id: "9" } }, { read: true, code: "FINISHED" }, none, "L"), "Published as media 9. It cannot be published again. Do not post this caption again.");
  assert.equal(reelAdvice({}, { read: true, code: "FINISHED" }, none, "L"), "L");
  assert.match(reelAdvice(unknown, { read: true, code: "PUBLISHED" }, none, "L"), /PUBLISHED, so the Reel is live/);
  assert.equal(reelAdvice(unknown, { read: true, code: "FINISHED" }, none, "L"), reelAdvice(unknown, { read: true, code: "FINISHED" }, none, "L"));
});

test("instagram_publish_reel: a cancel before the publish request sends nothing more; the publish request gets 15 s", async () => {
  const ac = new AbortController();
  const route = reelRoute({ statuses: ["IN_PROGRESS", "FINISHED"] });
  const h = await harness((u, c) => {
    const r = route(u, c);
    if (c.method === "GET" && u.pathname === CONTAINER_PATH && ac.signal.aborted === false && (r as any)?.body?.status_code === "FINISHED") ac.abort();
    return r;
  });
  await h.call("instagram_reel_create", { video_url: VIDEO_URL });
  const r = await h.direct("instagram_publish_reel", { container_id: CONTAINER_ID }, ac.signal);
  assert.equal(r.isError, true);
  assert.match(r.json.error, /canceled.*not published \(last status FINISHED\)/);
  assert.equal(publishes(r.calls).length, 0);
  assert.equal(outcome(h.dir), undefined);
  await h.close();

  const slow = await harness(reelRoute({ statuses: ["IN_PROGRESS", "FINISHED"], publish: () => { throw timeoutError(); } }));
  await slow.call("instagram_reel_create", { video_url: VIDEO_URL });
  const t = await slow.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.match(t.json.error, /no response within 15s/);
  await slow.close();
});

test("dry_run on every Reel and comment tool runs the checks, sends nothing, and shows the requests without the token", async () => {
  const { path } = videoFile(1234);
  const h = await harness(reelRoute());
  const file = await h.call("instagram_reel_create", { video_path: path, caption: "Hi", thumb_offset: 0, share_to_feed: true, dry_run: true });
  assert.equal(file.isError, false, file.text);
  assert.equal(file.calls.length, 0);
  assert.deepEqual(file.json.requests.map((r: any) => `${r.method} ${r.path ?? r.url}`), [
    `POST ${MEDIA_PATH}`,
    `POST https://rupload.facebook.com/ig-api-upload/${V}/{container-id}`,
    `GET /${V}/{container-id}`,
  ]);
  assert.deepEqual(file.json.requests[0].params, { media_type: "REELS", upload_type: "resumable", caption: "Hi", thumb_offset: 0, share_to_feed: "true" });
  assert.equal(file.json.requests[1].headers.file_size, "1234");
  assert.equal(file.json.requests[1].headers.offset, "0");
  assert.deepEqual(file.json.file, { path, size: 1234 });

  const fromUrl = await h.call("instagram_reel_create", { video_url: VIDEO_URL, dry_run: true });
  assert.equal(fromUrl.calls.length, 0);
  assert.deepEqual(fromUrl.json.requests[0].params, { media_type: "REELS", video_url: VIDEO_URL });
  assert.equal(fromUrl.json.requests.length, 2);
  assert.ok(!(await h.call("instagram_reel_status")).json.reels.length, "a dry run records no container");

  // The same validations as a real call.
  for (const [args, error] of [
    [{ video_url: "http://example.com/a.mp4" }, /video_url must be an https URL/],
    [{ video_url: VIDEO_URL, cover_url: "https://u:p@example.com/c.jpg" }, /cover_url contains a user name or password/],
    [{ video_url: VIDEO_URL, video_path: path }, /exactly one of video_path/],
    [{}, /exactly one of video_path/],
    [{ video_path: "relative/a.mp4" }, /absolute path/],
    [{ video_path: join(root, "missing.mp4") }, /could not be read \(no such file\)/],
    [{ video_path: videoFile(10, ".avi").path }, /MP4 or MOV/],
    [{ video_path: videoFile(0).path }, /empty file/],
    [{ video_path: root + "/" }, /MP4 or MOV|not a regular file/],
    [{ video_url: VIDEO_URL, caption: "x".repeat(2201) }, /caption is 2201 characters/],
  ] as Array<[Record<string, unknown>, RegExp]>) {
    for (const dry_run of [false, true]) {
      const r = await h.call("instagram_reel_create", { ...args, dry_run });
      assert.equal(r.isError, true, JSON.stringify(args));
      assert.match(r.json.error, error);
      assert.match(r.json.error, /Nothing was sent/);
      assert.equal(r.calls.length, 0);
    }
  }
  const negative = await h.call("instagram_reel_create", { video_url: VIDEO_URL, thumb_offset: -1, dry_run: true });
  assert.equal(negative.isError, true);
  assert.equal(negative.calls.length, 0);

  // Continue and publish dry runs check the record, then send nothing.
  const real = await harness(reelRoute({ upload: () => { throw timeoutError(); } }));
  await real.call("instagram_reel_create", { video_path: path });
  const cont = await real.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path, offset: 34, dry_run: true });
  assert.equal(cont.isError, false, cont.text);
  assert.equal(cont.calls.length, 0);
  assert.equal(cont.json.requests[1].headers.offset, "34");
  assert.equal(cont.json.requests[1].url, UPLOAD_URL);
  const pub = await real.call("instagram_publish_reel", { container_id: CONTAINER_ID, dry_run: true });
  assert.equal(pub.isError, false, pub.text);
  assert.equal(pub.calls.length, 0);
  assert.deepEqual(pub.json.requests.map((r: any) => `${r.method} ${r.path}`), [`GET ${CONTAINER_PATH}`, `POST ${PUBLISH_PATH}`, `GET /${V}/{media-id}`]);
  assert.equal(outcome(real.dir), undefined, "a publish dry run records nothing");
  const unknown = await real.call("instagram_publish_reel", { container_id: "17900000000000999", dry_run: true });
  assert.match(unknown.json.error, /has no record on this server/);
  const comment = await real.call("instagram_post_comment", { media_id: MEDIA_ID, message: "First!", dry_run: true });
  assert.equal(comment.calls.length, 0);
  assert.deepEqual(comment.json.requests.map((r: any) => `${r.method} ${r.path}`), [`GET ${MEDIA_ID_PATH}`, `POST ${MEDIA_ID_PATH}/comments`]);

  for (const o of [file, fromUrl, cont, pub, comment]) {
    assert.ok(!o.text.includes(FAKE_TOKEN));
    assert.ok(!o.text.includes("access_token"));
    assert.equal(o.json.nothing_sent, true);
  }
  await h.close();
  await real.close();
});

test("every new tool refuses an argument it does not define, before any request, dry_run included", async () => {
  const { path } = videoFile();
  const h = await harness(reelRoute());
  const cases: Array<[string, Record<string, unknown>, string]> = [
    ["instagram_reel_create", { video_url: VIDEO_URL, captions: "Hi" }, "captions"],
    ["instagram_reel_create", { video_path: path, cover: COVER_URL }, "cover"],
    ["instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path, offest: 5 }, "offest"],
    ["instagram_reel_status", { container_id: CONTAINER_ID, verbose: true }, "verbose"],
    ["instagram_publish_reel", { container_id: CONTAINER_ID, caption: "Hi" }, "caption"],
    ["instagram_post_comment", { media_id: MEDIA_ID, message: "Hi", text: "Hi" }, "text"],
  ];
  for (const [tool, args, key] of cases) {
    for (const dry_run of tool === "instagram_reel_status" ? [undefined] : [undefined, true]) {
      const r = await h.call(tool, dry_run === undefined ? args : { ...args, dry_run });
      assert.equal(r.isError, true, tool);
      assert.match(r.text, /Unknown argument/);
      assert.match(r.text, new RegExp(`\\b${key}\\b`));
      assert.match(r.text, /Nothing was sent/);
      assert.equal(r.calls.length, 0);
    }
  }
  const { tools } = await h.client.listTools();
  for (const name of ["instagram_reel_create", "instagram_reel_upload", "instagram_reel_status", "instagram_publish_reel", "instagram_post_comment"]) {
    assert.equal(tools.find((t) => t.name === name)?.inputSchema.additionalProperties, false, name);
  }
  await h.close();
});

test("instagram_post_comment comments once on the account's own media, and refuses media it cannot confirm is the account's", async () => {
  const owned = (owner: unknown, post: Reply = { body: { id: COMMENT_ID } }): Route => (u, c) => {
    if (c.method === "GET" && u.pathname === MEDIA_ID_PATH) return { body: owner === undefined ? { id: MEDIA_ID } : { id: MEDIA_ID, owner } };
    if (c.method === "POST" && u.pathname === `${MEDIA_ID_PATH}/comments`) return post;
    return undefined;
  };
  const h = await harness(owned({ id: FAKE_USER_ID }));
  const message = "First comment 😀 & a=b #tag";
  const r = await h.call("instagram_post_comment", { media_id: MEDIA_ID, message });
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(r.calls.map(sig), [`GET ${MEDIA_ID_PATH}`, `POST ${MEDIA_ID_PATH}/comments`]);
  assert.equal(r.calls[0].url.searchParams.get("fields"), "owner");
  assert.deepEqual(Object.fromEntries(r.calls[1].form!), { message, access_token: FAKE_TOKEN });
  assert.equal(r.calls[1].url.search, "");
  assert.deepEqual(r.json, { commented: true, comment_id: COMMENT_ID, media_id: MEDIA_ID });
  await h.close();

  for (const [owner, error] of [
    [{ id: FAKE_USER_ID_2 }, new RegExp(`belongs to Instagram account id ${FAKE_USER_ID_2}`)],
    [undefined, /did not return the owner/],
  ] as Array<[unknown, RegExp]>) {
    const f = await harness(owned(owner));
    const x = await f.call("instagram_post_comment", { media_id: MEDIA_ID, message: "Hi" });
    assert.match(x.json.error, error);
    assert.match(x.json.error, /Nothing was posted/);
    assert.equal(x.calls.filter((c) => c.method === "POST").length, 0);
    await f.close();
  }

  const failing = await harness(owned({ id: FAKE_USER_ID }, { status: 500, body: { error: { message: "Temporary", code: 2 } } }));
  const y = await failing.call("instagram_post_comment", { media_id: MEDIA_ID, message: "Hi" });
  assert.match(y.json.error, /Comment outcome unknown.*never retries a comment/);
  assert.equal(y.calls.filter((c) => c.method === "POST").length, 1);
  await failing.close();

  const denied = await harness(owned({ id: FAKE_USER_ID }, { status: 403, body: { error: { message: "(#10) Application does not have permission", code: 10 } } }));
  const z = await denied.call("instagram_post_comment", { media_id: MEDIA_ID, message: "Hi" });
  assert.match(z.json.error, /instagram_manage_comments/);
  await denied.close();

  const v = await harness(owned({ id: FAKE_USER_ID }));
  for (const [message, error] of [
    ["   ", /message is empty/],
    ["x".repeat(2201), /message is 2201 characters/],
    ["a\uD800b", /unpaired surrogate/],
  ] as Array<[string, RegExp]>) {
    const w = await v.call("instagram_post_comment", { media_id: MEDIA_ID, message });
    assert.match(w.json.error, error);
    assert.equal(w.calls.length, 0);
  }
  await v.close();
});

test("ruploadPost refuses any host but rupload.facebook.com, other ports, paths, queries and credentials; the URL builder refuses odd versions and ids", async () => {
  const { fetch, calls } = fakeFetch(() => ({ body: { success: true } }));
  const bytes = new Uint8Array(4);
  const refused: Array<[string, RegExp]> = [
    [`https://rupload.facebook.com.example.com/ig-api-upload/${V}/${CONTAINER_ID}`, /only https:\/\/rupload\.facebook\.com/],
    [`https://graph.facebook.com/ig-api-upload/${V}/${CONTAINER_ID}`, /only https:\/\/rupload\.facebook\.com/],
    [`http://rupload.facebook.com/ig-api-upload/${V}/${CONTAINER_ID}`, /only https/],
    [`https://rupload.facebook.com:8443/ig-api-upload/${V}/${CONTAINER_ID}`, /only https/],
    [`https://user@rupload.facebook.com/ig-api-upload/${V}/${CONTAINER_ID}`, /only https/],
    [`https://evil.example.com/ig-api-upload/${V}/${CONTAINER_ID}`, /only https/],
    [`https://rupload.facebook.com/ig-api-upload/${V}/${CONTAINER_ID}?x=1`, /no query string/],
    [`https://rupload.facebook.com/ig-api-upload/${V}/${CONTAINER_ID}#x`, /no query string/],
    [`https://rupload.facebook.com/video-upload/${V}/${CONTAINER_ID}`, /Refusing to upload/],
    [`https://rupload.facebook.com/ig-api-upload/${V}/me`, /Refusing to upload/],
    [`https://rupload.facebook.com/ig-api-upload/${V}/${CONTAINER_ID}/x/..%2F`, /Refusing to upload/],
  ];
  for (const [u, error] of refused) {
    await assert.rejects(ruploadPost(fetch, new URL(u), bytes, 0, 4, FAKE_TOKEN, 5_000), error, u);
  }
  await assert.rejects(ruploadPost(fetch, ruploadUrl(V, CONTAINER_ID), bytes, 1, 4, FAKE_TOKEN, 5_000), /from offset to the end/);
  assert.throws(() => ruploadUrl("v27.0/../x", CONTAINER_ID), /API version/);
  assert.throws(() => ruploadUrl(V, "1/../2"), /not numeric/);
  assert.equal(calls.length, 0);
  await ruploadPost(fetch, ruploadUrl(V, CONTAINER_ID), bytes, 0, 4, FAKE_TOKEN, 5_000);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].redirect, "error");
});

test("ruploadPost keeps the token out of its own errors: an echoed Authorization header, request or body is redacted", async () => {
  const token = "EAAfake/upload+token=with reserved~00000000000";
  const echo = async (url: string, init: any) => {
    throw new TypeError(`fetch failed for ${url} headers ${JSON.stringify(init.headers)}`, { cause: `Authorization: OAuth ${token}` });
  };
  const e1 = await ruploadPost(echo, ruploadUrl(V, CONTAINER_ID), new Uint8Array(2), 0, 2, token, 5_000).catch((e) => e);
  const html = fakeFetch(() => ({ status: 502, body: `<html>OAuth ${token}</html>` }));
  const e2 = await ruploadPost(html.fetch, ruploadUrl(V, CONTAINER_ID), new Uint8Array(2), 0, 2, token, 5_000).catch((e) => e);
  for (const e of [e1, e2]) {
    assert.match(e.message, /rupload\.facebook\.com|HTTP 502/);
    for (const form of [token, encodeURIComponent(token)]) assert.ok(!e.message.includes(form), e.message);
  }
});

test("a redirect from rupload is not followed: the request fails and the upload is reported incomplete", async () => {
  const { path } = videoFile();
  const followed: string[] = [];
  // What fetch does with redirect: "error" when the server answers 3xx.
  const h = await harness((u, c) => {
    if (u.host === "rupload.facebook.com") {
      assert.equal(c.redirect, "error");
      throw new TypeError("fetch failed", { cause: new Error("unexpected redirect") });
    }
    if (u.host !== "graph.facebook.com" && u.host !== "rupload.facebook.com") followed.push(u.toString());
    return reelRoute()(u, c);
  });
  const r = await h.call("instagram_reel_create", { video_path: path });
  assert.equal(r.isError, true);
  assert.match(r.json.error, /unexpected redirect/);
  assert.equal(r.json.upload, "incomplete");
  assert.deepEqual(followed, []);
  await h.close();
});

test("rupload's debug_info error is readable and redacted, and a rejected upload is incomplete, not complete", async () => {
  const body = JSON.stringify({ debug_info: { retriable: false, type: "ProcessingFailedError", message: `Request processing failed ${FAKE_TOKEN}` } });
  const e = apiErrorFrom(400, body, [FAKE_TOKEN], "publish");
  assert.match(e.message, /Instagram upload error \(HTTP 400\): ProcessingFailedError: Request processing failed \[redacted\] \(retriable: false\)/);
  assert.ok(!e.message.includes(FAKE_TOKEN));

  const { path } = videoFile();
  for (const upload of [
    { status: 400, body: JSON.parse(body) },
    { status: 200, body: { success: false } },
    { status: 400, body: { error: { message: "Error validating access token", code: 190 } } },
  ]) {
    const h = await harness(reelRoute({ upload }));
    const r = await h.call("instagram_reel_create", { video_path: path });
    assert.equal(r.isError, true);
    assert.equal(r.json.upload, "incomplete");
    assert.ok(!r.text.includes(FAKE_TOKEN));
    if (upload.status === 400 && (upload.body as any).error) assert.match(r.json.error, /Then run: pbpaste \| instagram-mcp save-token --slug test/);
    assert.equal(records(h.dir)[0].upload, "incomplete");
    await h.close();
  }
});

test("an unreadable record stops that container's upload and publish before anything is sent; the list names it", async () => {
  const { path } = videoFile();
  const h = await harness(reelRoute());
  mkdirSync(reelRecordDir(h.dir, "test"), { recursive: true });
  writeFileSync(join(reelRecordDir(h.dir, "test"), `${CONTAINER_ID}.json`), "{not json");
  for (const [tool, args] of [
    ["instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path }],
    ["instagram_publish_reel", { container_id: CONTAINER_ID }],
  ] as Array<[string, Record<string, unknown>]>) {
    for (const dry_run of [false, true]) {
      const r = await h.call(tool, { ...args, dry_run });
      assert.equal(r.isError, true, `${tool} dry_run=${dry_run}`);
      assert.match(r.json.error, /Could not read the Reel record/);
      assert.equal(r.calls.length, 0);
    }
  }
  const list = await h.call("instagram_reel_status");
  assert.deepEqual(list.json.unreadable_records, [`${CONTAINER_ID}.json`]);
  await h.close();
});

test("validateVideoPath enforces Meta's 300 MB limit; CallBudget never exceeds the call's time", () => {
  assert.equal(REEL_MAX_BYTES, 300_000_000);
  const { path } = videoFile(10, ".MOV");
  assert.equal(validateVideoPath(path).size, 10);
  let now = 0;
  const b = new CallBudget(() => now);
  assert.equal(b.requestTimeout(Number.POSITIVE_INFINITY, 3_000), 42_000);
  now = 40_500.5;
  assert.equal(b.requestTimeout(Number.POSITIVE_INFINITY), 4_499);
  assert.equal(b.requestTimeout(Number.POSITIVE_INFINITY, 3_000), undefined);
});

// An upload whose reply waits until released, to hold an upload in flight.
function gatedUpload() {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let started!: () => void;
  const uploadStarted = new Promise<void>((r) => (started = r));
  const upload = async (): Promise<Reply> => {
    started();
    await gate;
    return { body: { success: true } };
  };
  return { upload, uploadStarted, release };
}

test("an upload reply arriving after another server published the container keeps the publish record; a second publish is refused with no media_publish", async () => {
  const { path } = videoFile(5000);
  const g = gatedUpload();
  const a = await harness(reelRoute({ statuses: ["FINISHED"], upload: g.upload }));
  // A second server on the same record file, as another session runs one.
  const b = await harness(reelRoute({ statuses: ["FINISHED"] }), a.dir);
  const createP = a.client.callTool({ name: "instagram_reel_create", arguments: { video_path: path } });
  await g.uploadStarted;
  const p1 = await b.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.equal(p1.isError, false, p1.text);
  assert.equal(publishes(p1.calls).length, 1);
  g.release();
  await createP;
  const [rec] = records(a.dir);
  assert.equal(rec.upload, "complete");
  assert.equal(outcome(a.dir), "published", "the upload's write kept the publish record");
  for (const h of [a, b]) {
    const p2 = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.equal(p2.isError, true);
    assert.match(p2.json.error, /already published/);
    assert.equal(publishes(p2.calls).length, 0);
  }
  await a.close();
  await b.close();
});

test("instagram_publish_reel refuses a container whose upload is still running on this server", async () => {
  const { path } = videoFile(5000);
  const g = gatedUpload();
  const h = await harness(reelRoute({ statuses: ["FINISHED"], upload: g.upload }));
  const createP = h.client.callTool({ name: "instagram_reel_create", arguments: { video_path: path } });
  await g.uploadStarted;
  const p = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.equal(p.isError, true);
  assert.match(p.json.error, new RegExp(`upload to container ${CONTAINER_ID} is still running on this server.*Nothing was published`));
  assert.equal(p.calls.length, 0);
  g.release();
  await createP;
  const after = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.equal(after.isError, false, after.text);
  await h.close();
});

test("a media_publish refusal on the allowlist is recorded as refused with Meta's code, and a later publish sends exactly one more request", async () => {
  for (const [refusal, code] of [
    [{ status: 400, body: { error: { message: "Media ID is not available", code: 9007, error_subcode: 2207027 } } }, 9007],
    [{ status: 400, body: { error: { message: "The maximum number of posts was reached", code: 9, error_subcode: 2207042 } } }, 9],
  ] as Array<[Reply, number]>) {
    let sent = 0;
    const h = await harness(reelRoute({ statuses: ["FINISHED"], publish: () => (sent++ === 0 ? refusal : { body: { id: MEDIA_ID } }) }));
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    const p1 = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.equal(p1.isError, true);
    assert.match(p1.json.error, new RegExp(`Meta refused the media_publish request for container ${CONTAINER_ID}, so nothing was published`));
    assert.match(p1.json.error, new RegExp(`code ${code}`));
    assert.equal(publishes(p1.calls).length, 1);
    const summary = publishSummary(store(h.dir).get(CONTAINER_ID)!.publish)!;
    assert.equal(summary.outcome, "refused");
    assert.equal(summary.error_code, code);
    const s = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
    assert.match(s.json.meaning, /Ready to publish/);
    const p2 = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.equal(p2.isError, false, p2.text);
    assert.equal(publishes(p2.calls).length, 1);
    assert.equal(outcome(h.dir), "published");
    const p3 = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.match(p3.json.error, /already published/);
    assert.equal(p3.calls.length, 0);
    await h.close();
  }
});

test("an upload that times out says how big the file is, how long it had, and when repeating cannot help", async () => {
  const { path } = videoFile(6000);
  const clock = { now: 0 };
  const h = await harness(reelRoute({ statuses: ["IN_PROGRESS"], upload: () => { throw timeoutError(); } }), tokenDir(), { clock });
  const dry = await h.call("instagram_reel_create", { video_path: path, dry_run: true });
  assert.match(dry.json.upload_limit, /6000 bytes.*within one call.*at most about 42 s/);
  assert.match(dry.json.upload_limit, /video_url/);

  const first = await h.call("instagram_reel_create", { video_path: path });
  assert.equal(first.isError, true);
  assert.equal(first.json.file_size, 6000);
  assert.equal(first.json.upload_time_s, 42);
  assert.match(first.json.error, /no response within 42s/);
  assert.match(first.json.error, /A repeat only helps if this link can send the whole file within one call/);
  assert.match(first.json.error, /host the file and create the Reel with video_url/);
  assert.equal(records(h.dir)[0].upload_timeouts, 1);

  clock.now = 1_000_000;
  const dryNext = await h.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path, dry_run: true });
  assert.match(dryNext.json.upload_limit, /at most about 42 s/);
  const second = await h.call("instagram_reel_upload", { container_id: CONTAINER_ID, video_path: path });
  assert.equal(second.isError, true);
  assert.match(second.json.error, /timed out 2 times: this file cannot be uploaded from a local path on this link/);
  assert.match(second.json.error, /video_url/);
  assert.doesNotMatch(second.json.error, /Continue with instagram_reel_upload/);
  assert.equal(records(h.dir)[0].upload_timeouts, 2);
  await h.close();
});

test("the video file is read without blocking: a cancel during the read is honored and nothing is uploaded", async () => {
  const { path } = videoFile(5000);
  const ac = new AbortController();
  const h = await harness(reelRoute(), tokenDir(), {
    readVideo: async (p, s) => {
      ac.abort();
      return plainRead(p, s);
    },
  });
  const r = await h.direct("instagram_reel_create", { video_path: path }, ac.signal);
  assert.equal(r.isError, true);
  assert.match(r.json.error, /canceled while the video file was being read/);
  assert.equal(r.json.container_id, CONTAINER_ID);
  assert.equal(r.json.upload, "not started");
  assert.equal(uploads(r.calls).length, 0);
  await h.close();
});

test("the upload's timeout counts the time spent reading the file", async () => {
  const { path } = videoFile(5000);
  const clock = { now: 0 };
  const h = await harness(reelRoute({ upload: () => { throw timeoutError(); } }), tokenDir(), {
    clock,
    readVideo: async (p, s) => {
      clock.now += 20_000;
      return plainRead(p, s);
    },
  });
  const r = await h.call("instagram_reel_create", { video_path: path });
  assert.match(r.json.error, /no response within 22s/);
  assert.equal(r.json.upload_time_s, 22);
  await h.close();
});

// Fails the test instead of hanging when a call does not settle in time.
function within<T>(ms: number, p: Promise<T>): Promise<T> {
  let t: NodeJS.Timeout;
  return Promise.race([p, new Promise<T>((_, reject) => (t = setTimeout(() => reject(new Error(`no result within ${ms} ms`)), ms)))]).finally(() => clearTimeout(t));
}

test("a file read that stalls ends with the call's time: the result arrives on time, the read is aborted and nothing is uploaded", async () => {
  const { path } = videoFile(5000);
  const clock = { now: 0 };
  let readSignal: AbortSignal | undefined;
  const route = reelRoute();
  const h = await harness(
    (u, c) => {
      // The create takes most of the call: 2.5 s are left for the read.
      if (c.method === "POST" && u.pathname === MEDIA_PATH) clock.now += 39_500;
      return route(u, c);
    },
    tokenDir(),
    {
      clock,
      // A read stuck in the file system: it never settles and ignores its signal.
      readVideo: (_p, s) => {
        readSignal = s;
        return new Promise(() => {});
      },
    }
  );
  const started = Date.now();
  const r = await within(6_000, h.call("instagram_reel_create", { video_path: path }));
  const took = Date.now() - started;
  assert.ok(took >= 2_400 && took < 4_500, `took ${took} ms`);
  assert.equal(r.isError, true);
  assert.match(r.json.error, /time ran out while the video file was being read/);
  assert.equal(r.json.container_id, CONTAINER_ID);
  assert.equal(readSignal?.aborted, true);
  assert.equal(uploads(r.calls).length, 0);
  await h.close();
});

test("a cancel stops a stalled file read at once: the result says so, the read is aborted and nothing is uploaded", async () => {
  const { path } = videoFile(5000);
  const ac = new AbortController();
  let readSignal: AbortSignal | undefined;
  const h = await harness(reelRoute(), tokenDir(), {
    readVideo: (_p, s) => {
      readSignal = s;
      setTimeout(() => ac.abort(), 50);
      return new Promise(() => {});
    },
  });
  const started = Date.now();
  const r = await within(3_000, h.direct("instagram_reel_create", { video_path: path }, ac.signal));
  assert.ok(Date.now() - started < 1_000);
  assert.match(r.json.error, /canceled while the video file was being read/);
  assert.equal(readSignal?.aborted, true);
  assert.equal(uploads(r.calls).length, 0);
  await h.close();
});

test("only one Reel upload runs at a time: a second is refused before anything is sent", async () => {
  const { path } = videoFile(5000);
  const other = videoFile(4000).path;
  const g = gatedUpload();
  const route = reelRoute({ statuses: ["IN_PROGRESS"], upload: g.upload });
  const h = await harness((u, c) =>
    c.method === "POST" && u.pathname === MEDIA_PATH && c.form?.has("video_url") ? { body: { id: "17900000000000102" } } : route(u, c)
  );
  const createP = h.client.callTool({ name: "instagram_reel_create", arguments: { video_path: path } });
  await g.uploadStarted;
  const second = await h.call("instagram_reel_create", { video_path: other });
  assert.equal(second.isError, true);
  assert.match(second.json.error, /Another Reel upload \(container \d+\) is still running on this server; only one runs at a time/);
  assert.match(second.json.error, /Nothing was sent/);
  assert.equal(second.calls.length, 0);
  // A video_url sends no bytes from here, so it is not held up.
  const byUrl = await h.call("instagram_reel_create", { video_url: VIDEO_URL });
  assert.equal(byUrl.isError, false, byUrl.text);
  g.release();
  await createP;
  await h.close();
});

test("instagram_reel_status keeps to the call's time and honors a cancel when it must look up the account", async () => {
  const dir = join(root, `t${n++}`);
  writeCreds(dir, undefined);
  const clock = { now: 0 };
  const route = reelRoute({ statuses: ["IN_PROGRESS"] });
  const h = await harness(
    (u, c) => {
      if (u.pathname === `/${V}/me/assigned_instagram_accounts`) {
        clock.now += 44_000;
        return { body: { data: [{ id: FAKE_USER_ID, username: FAKE_USERNAME }] } };
      }
      return route(u, c);
    },
    dir,
    { clock }
  );
  const late = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
  assert.equal(late.isError, true);
  assert.match(late.json.error, /time ran out/);
  assert.equal(late.calls.filter((c) => c.url.pathname === CONTAINER_PATH).length, 0);

  const ac = new AbortController();
  ac.abort();
  for (const args of [{ container_id: CONTAINER_ID }, {}]) {
    clock.now = 0;
    const r = await h.direct("instagram_reel_status", args, ac.signal);
    assert.equal(r.isError, true);
    assert.match(r.json.error, /canceled before anything was sent/);
    assert.equal(r.calls.length, 0);
  }
  await h.close();
});

test("text from Meta is redacted before it is cut, so a token across the cut leaves no fragment", async () => {
  const fragment = FAKE_TOKEN.slice(0, 10);
  const { path } = videoFile(3000);
  const up = await harness(reelRoute({ upload: { body: { success: false, note: "x".repeat(160) + FAKE_TOKEN } } }));
  const r1 = await up.call("instagram_reel_create", { video_path: path });
  assert.equal(r1.isError, true);
  assert.match(r1.text, /did not confirm the upload/);
  assert.ok(!r1.text.includes(fragment), r1.text);
  await up.close();

  const route = reelRoute();
  const st = await harness((u, c) =>
    c.method === "GET" && u.pathname === CONTAINER_PATH ? { body: { status_code: "Q".repeat(60) + FAKE_TOKEN, status: "s".repeat(290) + FAKE_TOKEN } } : route(u, c)
  );
  const r2 = await st.call("instagram_reel_status", { container_id: CONTAINER_ID });
  assert.equal(r2.isError, false, r2.text);
  assert.ok(!r2.text.includes(fragment), r2.text);
  await st.close();
});

// Server processes for the cross-process tests: each child runs the real
// server against a fake fetch and the shared token directory. Requests are
// stubbed; every media_publish a child sends is appended (one line, O_APPEND)
// to a shared log, so the parent counts sends across all processes.
const PUBLISH_CHILD = `
const [serverMod, testingMod, dir, log, mode, ids, rounds, goAt, now] = process.argv.slice(1);
const { createServer } = await import(serverMod);
const { fakeFetch } = await import(testingMod);
const { appendFileSync, readFileSync } = await import("node:fs");
const sendsOf = (id) => readFileSync(log, "utf-8").split("\\n").filter((l) => l === id).length;
const { fetch } = fakeFetch((u, c) => {
  const id = c.form?.get("creation_id");
  if (c.method === "POST" && u.pathname.endsWith("/media_publish")) {
    appendFileSync(log, id + "\\n");
    if (mode === "refused-once" && sendsOf(id) === 1) return { status: 400, body: { error: { message: "Media ID is not available", code: 9007, error_subcode: 2207027 } } };
    if (mode === "transient") {
      const n = Number(id.slice(-1)) % 4;
      if (n === 0) return { status: 400, body: { error: { message: "transient", code: 2 } } };
      if (n === 1) return { status: 400, body: { error: { message: "unknown", code: -1, error_subcode: 2207001 } } };
      if (n === 2) return { status: 500, body: { error: { message: "fail", code: 1 } } };
      throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
    }
    return { body: { id: "18000000000000199" } };
  }
  if (c.method === "GET" && u.pathname.startsWith("/v27.0/179")) return { body: { status_code: "FINISHED" } };
  if (c.method === "GET") return { body: { id: "18000000000000199" } };
  return undefined;
});
const server = createServer({ slug: "test", tokenDir: dir, apiVersion: "v27.0", fetch, now: () => new Date(now), sleep: async () => {} });
const publish = server._registeredTools.instagram_publish_reel.handler;
while (Date.now() < Number(goAt)) {}
for (let r = 0; r < Number(rounds); r++) {
  for (const id of ids.split(",")) await publish({ container_id: id }, { signal: new AbortController().signal });
}
`;

function runChild(script: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ["--input-type=module", "-e", script, ...args], (err, stdout, stderr) =>
      err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout)
    );
  });
}

// Creates a token directory with recorded url containers `ids`.
function seedContainers(ids: string[]): string {
  const dir = tokenDir();
  const st = store(dir);
  for (const id of ids) st.add({ container_id: id, account_id: FAKE_USER_ID, created_at: NOW.toISOString(), source: "url" });
  return dir;
}

async function racePublishes(mode: "ok" | "transient" | "refused-once", processes: number, rounds: number) {
  const ids = Array.from({ length: 12 }, (_, i) => `1790000000000${String(1000 + i)}`);
  const dir = seedContainers(ids);
  const log = join(dir, "sends.log");
  writeFileSync(log, "");
  const goAt = Date.now() + 500;
  const mods = [new URL("./server.js", import.meta.url).href, new URL("./testing.js", import.meta.url).href];
  await Promise.all(
    Array.from({ length: processes }, () => runChild(PUBLISH_CHILD, [...mods, dir, log, mode, ids.join(","), String(rounds), String(goAt), NOW.toISOString()]))
  );
  const sends = readFileSync(log, "utf-8").split("\n").filter(Boolean);
  return { dir, ids, count: (id: string) => sends.filter((l) => l === id).length };
}

test("across concurrent server processes, media_publish is sent once per container", async () => {
  const { dir, ids, count } = await racePublishes("ok", 4, 3);
  for (const id of ids) {
    assert.equal(count(id), 1, id);
    assert.equal(outcome(dir, id), "published");
  }
});

test("across concurrent server processes, transient errors, 5xx and timeouts never lead to a second media_publish", async () => {
  const { dir, ids, count } = await racePublishes("transient", 4, 3);
  for (const id of ids) {
    assert.equal(count(id), 1, id);
    assert.equal(outcome(dir, id), "unknown");
  }
});

test("across concurrent server processes, an allowlisted refusal allows exactly one more media_publish", async () => {
  const { dir, ids, count } = await racePublishes("refused-once", 4, 3);
  for (const id of ids) {
    assert.equal(count(id), 2, id);
    assert.equal(outcome(dir, id), "published");
  }
});

// Each child works on its own containers: records them, then repeatedly
// changes their records and markers while reading the whole directory.
const RECORD_CHILD = `
const [mod, dir, tag, ids, rounds, now] = process.argv.slice(1);
const { ReelRecords } = await import(mod);
const st = new ReelRecords(dir, () => new Date(now));
const mine = ids.split(",");
for (const id of mine) st.add({ container_id: id, account_id: tag, created_at: now, source: "file", video_path: "/v/" + tag, file_size: 1, file_mtime_ms: 1, upload: "not started" });
for (let r = 0; r < Number(rounds); r++) {
  for (const id of mine) {
    st.update(id, (c) => ({ upload: "incomplete", upload_timeouts: (c.upload_timeouts ?? 0) + 1 }));
    const n = st.beginPublish(id, now);
    st.closeAttempt(id, n, { reason: "refused", at: now });
  }
  const { unreadable } = st.all();
  if (unreadable.length) throw new Error("unreadable: " + unreadable.join(","));
}
for (const id of mine) st.markUploaded(id);
`;

test("two server processes working on different containers neither alter nor lose each other's records; no shared file or lock file exists", async () => {
  const dir = reelRecordDir(join(root, `t${n++}`), "test");
  const a = Array.from({ length: 10 }, (_, i) => `17900000000${2000 + i}`);
  const b = Array.from({ length: 10 }, (_, i) => `17900000000${3000 + i}`);
  const mod = new URL("./reels.js", import.meta.url).href;
  await Promise.all([
    runChild(RECORD_CHILD, [mod, dir, "a", a.join(","), "25", NOW.toISOString()]),
    runChild(RECORD_CHILD, [mod, dir, "b", b.join(","), "25", NOW.toISOString()]),
  ]);
  const st = new ReelRecords(dir, () => NOW);
  const { reels, unreadable } = st.all();
  assert.deepEqual(unreadable, []);
  assert.equal(reels.length, 20);
  for (const [tag, ids] of [["a", a], ["b", b]] as const) {
    for (const id of ids) {
      const v = st.get(id)!;
      assert.equal(v.account_id, tag, id);
      assert.equal(v.video_path, `/v/${tag}`, id);
      assert.equal(v.upload_timeouts, 25, id);
      assert.equal(v.upload, "complete", id);
      assert.equal(v.publish.attempt?.n, 25, id);
    }
  }
  for (const name of readdirSync(dir)) {
    assert.match(name, /^\d+\.(json|uploaded|published|publish-\d+(\.closed)?)$/, `only per-container files: ${name}`);
  }
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(join(dir, `${a[0]}.json`)).mode & 0o777, 0o600);
  assert.equal(statSync(join(dir, `${a[0]}.publish-1`)).mode & 0o777, 0o600);
});

test("a container id that is not a plain numeric id can name no file outside the record directory", () => {
  const base = join(root, `t${n++}`);
  const dir = reelRecordDir(base, "test");
  const st = new ReelRecords(dir, () => NOW);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(base, "outside.json"), JSON.stringify({ container_id: "../outside", account_id: "1", created_at: NOW.toISOString(), source: "url" }));
  const bad = ["../outside", "..", "1/../../outside", "/tmp/x", "1.json", "", "12a", "1\0", " 1", "1".repeat(31)];
  for (const id of bad) {
    const rec = { container_id: id, account_id: "1", created_at: NOW.toISOString(), source: "url" as const };
    assert.throws(() => st.add(rec), /not a numeric container id/, JSON.stringify(id));
    assert.throws(() => st.get(id), /not a numeric container id/, JSON.stringify(id));
    assert.throws(() => st.update(id, () => ({})), /not a numeric container id/, JSON.stringify(id));
    assert.throws(() => st.beginPublish(id, NOW.toISOString()), /not a numeric container id/, JSON.stringify(id));
    assert.throws(() => st.markPublished(id), /not a numeric container id/, JSON.stringify(id));
    assert.throws(() => st.markUploaded(id), /not a numeric container id/, JSON.stringify(id));
    assert.throws(() => st.closeAttempt(id, 1, { reason: "refused", at: "" }), /not a numeric container id/, JSON.stringify(id));
  }
  assert.deepEqual(readdirSync(base).sort(), ["instagram-test-reels", "outside.json"]);
  assert.deepEqual(readdirSync(dir), []);
});

test("records expire per container after 7 days, removing all of that container's files and no other's", () => {
  const dir = reelRecordDir(join(root, `t${n++}`), "test");
  const old = new ReelRecords(dir, () => new Date(NOW.getTime() - 8 * DAY));
  old.add({ container_id: "1", account_id: "1", created_at: new Date(NOW.getTime() - 8 * DAY).toISOString(), source: "url" });
  old.beginPublish("1", NOW.toISOString());
  const st = new ReelRecords(dir, () => NOW);
  st.add({ container_id: "11", account_id: "1", created_at: NOW.toISOString(), source: "url" });
  st.markPublished("11");
  assert.equal(st.get("1"), undefined);
  assert.deepEqual(readdirSync(dir).sort(), ["11.json", "11.published"]);
});

test("a write that fails while a publish is being recorded leaves no marker and sends nothing; a later publish of the container is allowed", async () => {
  const h = await harness(reelRoute());
  await h.call("instagram_reel_create", { video_url: VIDEO_URL });
  const dir = reelRecordDir(h.dir, "test");
  const w = mock.method(fs, "writeSync", () => {
    throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
  });
  syncBuiltinESMExports();
  let failed;
  try {
    failed = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  } finally {
    w.mock.restore();
    syncBuiltinESMExports();
  }
  assert.ok(w.mock.callCount() > 0, "the failing write was reached");
  assert.equal(failed.isError, true);
  assert.match(failed.json.error, /so it was not sent/);
  assert.equal(publishes(failed.calls).length, 0);
  assert.deepEqual(readdirSync(dir), [`${CONTAINER_ID}.json`]);
  assert.equal(outcome(h.dir), undefined);
  const p = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
  assert.equal(p.isError, false, p.text);
  assert.equal(publishes(p.calls).length, 1);
  await h.close();
});

test("a publish marker whose time cannot be read shows its file's time and stays blocked, however old", async () => {
  for (const contents of ["", "{not json", JSON.stringify({ sent_at: "unknown" })]) {
    for (const old of [true, false]) {
      const label = `${JSON.stringify(contents)} old=${old}`;
      const h = await harness(reelRoute({ statuses: ["FINISHED"] }));
      await h.call("instagram_reel_create", { video_url: VIDEO_URL });
      const marker = join(reelRecordDir(h.dir, "test"), `${CONTAINER_ID}.publish-1`);
      writeFileSync(marker, contents, { mode: 0o600 });
      const at = new Date(NOW.getTime() - (old ? 6 * 60 * 60_000 : 60_000));
      utimesSync(marker, at, at);
      const st = await h.call("instagram_reel_status", { container_id: CONTAINER_ID });
      const p = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
      assert.match(st.json.meaning, /outcome is unknown/, label);
      assert.match(st.json.meaning, new RegExp(at.toISOString().replace(/[.]/g, "[.]")), label);
      assert.equal(p.isError, true, label);
      assert.equal(p.calls.length, 0, label);
      await h.close();
    }
  }
});

test("only a closure recording Meta's refusal reopens publishing; a damaged or other closure leaves the container blocked", async () => {
  for (const [contents, reopens] of [
    [JSON.stringify({ reason: "refused", at: NOW.toISOString(), error_code: 9007, error_subcode: 2207027 }), true],
    [JSON.stringify({ reason: "not published", at: NOW.toISOString() }), false],
    ["{not json", false],
    ["", false],
  ] as const) {
    const h = await harness(reelRoute({ statuses: ["FINISHED"] }));
    await h.call("instagram_reel_create", { video_url: VIDEO_URL });
    const dir = reelRecordDir(h.dir, "test");
    writeFileSync(join(dir, `${CONTAINER_ID}.publish-1`), JSON.stringify({ sent_at: NOW.toISOString() }), { mode: 0o600 });
    writeFileSync(join(dir, `${CONTAINER_ID}.publish-1.closed`), contents, { mode: 0o600 });
    const p = await h.call("instagram_publish_reel", { container_id: CONTAINER_ID });
    assert.equal(p.isError, !reopens, `${contents}: ${p.text}`);
    assert.equal(publishes(p.calls).length, reopens ? 1 : 0, contents);
    await h.close();
  }
});

test("a record file that cannot be read expires by its file's time, removing that container's markers and leftover temp files", () => {
  const dir = reelRecordDir(join(root, `t${n++}`), "test");
  const st = new ReelRecords(dir, () => NOW);
  st.add({ container_id: "11", account_id: "1", created_at: NOW.toISOString(), source: "url" });
  for (const [id, age] of [["1", 8 * DAY], ["2", 6 * DAY]] as const) {
    for (const name of [`${id}.publish-1`, `${id}.json.tmp-0a1b2c3d4e5f`]) writeFileSync(join(dir, name), "");
    const rec = join(dir, `${id}.json`);
    writeFileSync(rec, "{not json");
    const at = new Date(NOW.getTime() - age);
    utimesSync(rec, at, at);
  }
  const { reels, unreadable } = st.all();
  assert.deepEqual(reels.map((r) => r.container_id), ["11"]);
  assert.deepEqual(unreadable, ["2.json"]);
  assert.deepEqual(readdirSync(dir).sort(), ["11.json", "2.json", "2.json.tmp-0a1b2c3d4e5f", "2.publish-1"]);
});

test("every request went to graph.facebook.com or rupload.facebook.com with redirects refused and a timeout; the token went only to those two hosts; no output held it", () => {
  assert.ok(allCalls.length > 30, `expected the tests above to have made requests, got ${allCalls.length}`);
  assert.ok(allCalls.some((c) => c.url.host === "rupload.facebook.com"));
  for (const c of allCalls) {
    assert.equal(c.url.protocol, "https:");
    assert.ok(c.url.host === "graph.facebook.com" || c.url.host === "rupload.facebook.com", `${c.tool} called ${c.url.host}`);
    assert.equal(c.redirect, "error");
    assert.equal(c.hasSignal, true);
    if (c.url.host === "rupload.facebook.com") {
      assert.equal(c.method, "POST");
      assert.match(c.url.pathname, /^\/ig-api-upload\/v27\.0\/\d+$/);
      assert.equal(c.url.search, "");
      assert.equal(c.headers?.authorization, `OAuth ${FAKE_TOKEN}`);
      assert.ok(["instagram_reel_create", "instagram_reel_upload"].includes(c.tool), c.tool);
    } else if (c.method === "POST") {
      assert.match(c.url.pathname, /^\/v27\.0\/\d+\/(media|media_publish|comments)$/);
      assert.equal(c.url.search, "");
      assert.equal(c.headers?.authorization, undefined);
    }
  }
  assert.ok(allOutputs.length > 30);
  for (const o of allOutputs) assert.ok(!o.includes(FAKE_TOKEN));
});
