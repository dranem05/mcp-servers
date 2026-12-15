import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";
import type { FetchLike, HttpResponseLike } from "./http.js";
import type { YouTubeAuth } from "./auth.js";
import { recordKey } from "./upload-state.js";
import { fileFingerprint } from "./video-upload.js";

// Several real server processes sharing one record directory, each with its
// own stub of Google's resumable-upload endpoint. Nothing here reaches the
// network.

const MiB = 1024 * 1024;
const UPLOAD = "https://www.googleapis.com/auth/youtube.upload";
const BASE = { title: "A test upload", privacyStatus: "private", selfDeclaredMadeForKids: false, chunkSizeMiB: 1 };
const RECORD_NAME_RE = /^\d+-[0-9a-f]{64}\.\d+\.json$/;

const dir = mkdtempSync(join(tmpdir(), "youtube-mcp-processes-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// The program each child runs: a server on `uploadDir`, driven through an
// MCP client, calling `steps` in order once the wall clock reaches
// `startAt`. Its stub gives each session its own address and the video id
// VID-<pid>-<n>; with `failFromChunk`, every PUT from that chunk on gets no
// response. It prints one JSON line, then, with `holdOpen`, stays alive
// until killed.
const CHILD = `
const plan = JSON.parse(process.env.PLAN);
const { createServer } = await import(plan.serverUrl);
const { Client } = await import(plan.clientUrl);
const { InMemoryTransport } = await import(plan.transportUrl);
const sessions = new Map();
let sessionsStarted = 0;
let chunks = 0;
const response = (status, headers = {}, body = "") => {
  const h = new Headers(headers);
  return { status, headers: { get: (n) => h.get(n) }, text: async () => body };
};
const fetch = async (url, init) => {
  if (init.method === "POST") {
    const n = ++sessionsStarted;
    const location = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=CHILD-" + process.pid + "-" + n;
    sessions.set(location, { n, total: Number(init.headers["X-Upload-Content-Length"]), received: 0 });
    return response(200, { Location: location });
  }
  const s = sessions.get(url);
  if (plan.failFromChunk && chunks + 1 >= plan.failFromChunk) throw new TypeError("fetch failed");
  const done = () => response(201, {}, JSON.stringify({ id: "VID-" + process.pid + "-" + s.n, status: { privacyStatus: "private", uploadStatus: "uploaded" } }));
  const progress = () => (s.received ? response(308, { Range: "bytes=0-" + (s.received - 1) }) : response(308));
  if (init.headers["Content-Range"].startsWith("bytes */")) return s.received === s.total ? done() : progress();
  chunks++;
  s.received += init.body.length;
  return s.received === s.total ? done() : progress();
};
const server = createServer({
  getAuth: () => ({ getAccessToken: async () => ({ token: "ya29.FAKE-CHILD-TOKEN" }) }),
  getScopes: () => [${JSON.stringify(UPLOAD)}],
  uploadDir: plan.uploadDir,
  fetch,
});
const [a, b] = InMemoryTransport.createLinkedPair();
await server.connect(b);
const client = new Client({ name: "child", version: "0.0.0" });
await client.connect(a);
while (Date.now() < plan.startAt) await new Promise((r) => setTimeout(r, 1));
const results = [];
for (const step of plan.steps) {
  const res = await client.callTool({ name: step.tool, arguments: step.args });
  results.push(JSON.parse(res.content[0].text));
}
process.stdout.write(JSON.stringify({ pid: process.pid, sessionsStarted, results }) + "\\n", () => {
  if (!plan.holdOpen) process.exit(0);
});
setInterval(() => {}, 1 << 30);
`;

interface ChildOutput {
  pid: number;
  sessionsStarted: number;
  results: any[];
}

interface Plan {
  uploadDir: string;
  steps: Array<{ tool: string; args: Record<string, unknown> }>;
  startAt?: number;
  failFromChunk?: number;
  holdOpen?: boolean;
}

// Starts a child and resolves with its output line.
function runChild(plan: Plan): { child: ChildProcess; output: Promise<ChildOutput> } {
  const full = {
    startAt: 0,
    ...plan,
    serverUrl: new URL("./server.js", import.meta.url).href,
    clientUrl: import.meta.resolve("@modelcontextprotocol/sdk/client/index.js"),
    transportUrl: import.meta.resolve("@modelcontextprotocol/sdk/inMemory.js"),
  };
  const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], {
    env: { ...process.env, PLAN: JSON.stringify(full) },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const output = new Promise<ChildOutput>((resolve, reject) => {
    let text = "";
    child.stdout!.on("data", (d) => {
      text += d;
      const nl = text.indexOf("\n");
      if (nl >= 0) resolve(JSON.parse(text.slice(0, nl)));
    });
    child.on("error", reject);
    child.on("exit", (code) => reject(new Error(`child exited ${code} before reporting`)));
  });
  return { child, output };
}

function exited(child: ChildProcess): Promise<void> {
  return child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise((r) => child.once("exit", () => r()));
}

function records(uploadDir: string): Array<{ name: string; record: any }> {
  return readdirSync(uploadDir).map((name) => ({ name, record: RECORD_NAME_RE.test(name) ? JSON.parse(readFileSync(join(uploadDir, name), "utf8")) : undefined }));
}

test("property 1: the same content started at once by many processes, from different paths and names, makes one video", async () => {
  for (let round = 1; round <= 3; round++) {
    const uploadDir = join(dir, `same-${round}`, "uploads");
    const content = randomBytes(2 * MiB);
    const paths = Array.from({ length: 8 }, (_, i) => {
      const p = join(dir, `same-${round}`, `copy-${i}`, `video-${i}.mp4`);
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, content);
      return p;
    });
    const startAt = Date.now() + 1500;
    const children = paths.map((filePath) => runChild({ uploadDir, startAt, steps: [{ tool: "youtube_video_upload", args: { ...BASE, filePath } }] }));
    const outputs = await Promise.all(children.map((c) => c.output));
    await Promise.all(children.map((c) => exited(c.child)));

    const sessions = outputs.reduce((n, o) => n + o.sessionsStarted, 0);
    const completed = outputs.flatMap((o) => o.results).filter((r) => r.state === "completed");
    assert.equal(sessions, 1, `round ${round}: one upload session in total, got ${sessions}`);
    assert.equal(completed.length, 1, `round ${round}: one video`);
    for (const r of outputs.flatMap((o) => o.results)) {
      if (r.state !== "completed") assert.match(r.error, /already in progress|already uploaded as video VID-|at the same moment/, JSON.stringify(r));
    }
    const files = records(uploadDir);
    assert.equal(files.length, 1, `round ${round}: one record: ${files.map((f) => f.name)}`);
    assert.equal(files[0].record.video.videoId, completed[0].videoId);
  }
});

test("property 4: processes uploading different content at once never alter or lose each other's records, with no shared file or lock", async () => {
  const uploadDir = join(dir, "different", "uploads");
  const perChild = 3;
  // Same size for every file, so only the content tells them apart.
  const plans = Array.from({ length: 6 }, (_, c) =>
    Array.from({ length: perChild }, (_, i) => {
      const p = join(dir, "different", `child-${c}`, `clip.mp4`.replace("clip", `clip-${i}`));
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, randomBytes(3 * MiB));
      return p;
    })
  );
  const startAt = Date.now() + 1500;
  const children = plans.map((files) =>
    runChild({
      uploadDir,
      startAt,
      steps: [
        ...files.map((filePath) => ({ tool: "youtube_video_upload", args: { ...BASE, filePath } })),
        ...files.map((filePath) => ({ tool: "youtube_video_upload_continue", args: { filePath } })),
      ],
    })
  );
  const outputs = await Promise.all(children.map((c) => c.output));
  await Promise.all(children.map((c) => exited(c.child)));

  const byPath = new Map<string, string>();
  outputs.forEach((o, c) => {
    const started = o.results.slice(0, perChild);
    const readBack = o.results.slice(perChild);
    started.forEach((r, i) => {
      assert.equal(r.state, "completed", JSON.stringify(r));
      assert.equal(r.videoId, `VID-${o.pid}-${i + 1}`);
      assert.equal(readBack[i].videoId, r.videoId, "each process reads back its own record unchanged");
      byPath.set(realpathSync(plans[c][i]), r.videoId);
    });
  });
  const files = records(uploadDir);
  assert.equal(files.length, plans.length * perChild, `one file per upload, nothing else: ${files.map((f) => f.name)}`);
  for (const { name, record } of files) {
    assert.ok(record, `only record files in the directory (found ${name})`);
    assert.equal(record.state, "completed");
    assert.equal(record.video.videoId, byPath.get(record.filePath), `${name} still belongs to the upload that made it`);
    assert.equal(record.fingerprint, await fileFingerprint(record.filePath, 3 * MiB), `${name} holds the record of the content at its path`);
    assert.ok(name.startsWith(`${recordKey(record.fingerprint)}.`), `${name} is named from its own content`);
  }
});

test("a live process that owns an upload keeps it; once that process has exited, another takes it over and finishes it", async () => {
  const uploadDir = join(dir, "owner", "uploads");
  mkdirSync(join(dir, "owner"), { recursive: true });
  const file = join(dir, "owner", "clip.mp4");
  writeFileSync(file, randomBytes(3 * MiB));
  const owner = runChild({ uploadDir, failFromChunk: 2, holdOpen: true, steps: [{ tool: "youtube_video_upload", args: { ...BASE, filePath: file } }] });
  const first = (await owner.output).results[0];
  assert.equal(first.state, "in_progress", JSON.stringify(first));
  assert.equal(first.bytesConfirmedBeforeLastRequest, MiB);

  // This process's stub holds what the owner's session holds: the first MiB.
  const sent: string[] = [];
  let received = MiB;
  const total = 3 * MiB;
  const reply = (status: number, headers: Record<string, string> = {}, body = ""): HttpResponseLike => {
    const h = new Headers(headers);
    return { status, headers: { get: (n) => h.get(n) }, text: async () => body };
  };
  const fetch: FetchLike = async (url, init) => {
    assert.match(url, /upload_id=CHILD-/, "only the recorded session is used");
    sent.push(init.headers["Content-Range"]);
    if (!init.headers["Content-Range"].startsWith("bytes */")) received += (init.body as Uint8Array).length;
    if (received === total) return reply(201, {}, JSON.stringify({ id: "VID-TAKEN-OVER", status: { privacyStatus: "private" } }));
    return reply(308, { Range: `bytes=0-${received - 1}` });
  };
  const server = createServer({
    getAuth: () => ({ getAccessToken: async () => ({ token: "ya29.FAKE-PARENT-TOKEN" }) }) as unknown as YouTubeAuth,
    getScopes: () => [UPLOAD],
    uploadDir,
    fetch,
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  const client = new Client({ name: "parent", version: "0.0.0" });
  await client.connect(a);
  const callTool = async (name: string, args: Record<string, unknown>) =>
    JSON.parse(((await client.callTool({ name, arguments: args })) as any).content[0].text);

  for (const [tool, args] of [
    ["youtube_video_upload_continue", { filePath: file }],
    ["youtube_video_upload_continue", { filePath: file, dry_run: true }],
    ["youtube_video_upload_abandon", { filePath: file }],
  ] as const) {
    const out = await callTool(tool, args);
    assert.match(out.error, new RegExp(`another server process \\(pid ${owner.child.pid}\\) that is still running`), `${tool}: ${JSON.stringify(out)}`);
  }
  assert.deepEqual(sent, [], "nothing was sent while the owner lives");

  owner.child.kill("SIGKILL");
  await exited(owner.child);
  const out = await callTool("youtube_video_upload_continue", { filePath: file });
  assert.equal(out.state, "completed", JSON.stringify(out));
  assert.equal(out.videoId, "VID-TAKEN-OVER");
  assert.equal(sent[0], `bytes */${total}`, "the new owner first asks Google how much it holds");
  const files = records(uploadDir);
  assert.equal(files.length, 1);
  assert.equal(files[0].record.owner.pid, process.pid);
});

test("copies of one content uploaded one after another by different processes stay one video", async () => {
  const uploadDir = join(dir, "sequential", "uploads");
  mkdirSync(join(dir, "sequential"), { recursive: true });
  const first = join(dir, "sequential", "a.mp4");
  writeFileSync(first, randomBytes(MiB));
  const second = join(dir, "sequential", "renamed-copy.mov");
  copyFileSync(first, second);
  const one = runChild({ uploadDir, steps: [{ tool: "youtube_video_upload", args: { ...BASE, filePath: first } }] });
  const r1 = (await one.output).results[0];
  await exited(one.child);
  const two = runChild({ uploadDir, steps: [{ tool: "youtube_video_upload", args: { ...BASE, filePath: second } }] });
  const r2 = (await two.output).results[0];
  await exited(two.child);
  assert.equal(r1.state, "completed");
  assert.match(r2.error, new RegExp(`already uploaded as video ${r1.videoId}`));
});
