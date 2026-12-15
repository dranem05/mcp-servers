import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ownedByOtherLiveProcess, recordKey, THIS_PROCESS, UploadStore, type UploadRecord } from "./upload-state.js";

const dir = mkdtempSync(join(tmpdir(), "youtube-mcp-state-"));
after(() => rmSync(dir, { recursive: true, force: true }));

let n = 0;
function fingerprint(size = 100): string {
  return `${size}:${(++n).toString(16).padStart(64, "0")}`;
}

function record(fp: string, extra: Partial<UploadRecord> = {}): UploadRecord {
  return {
    uploadId: `u-${++n}`,
    filePath: "/videos/clip.mp4",
    fingerprint: fp,
    sizeBytes: 100,
    mtimeMs: 0,
    mimeType: "video/mp4",
    chunkBytes: 1,
    requested: { title: "t", privacyStatus: "private", selfDeclaredMadeForKids: false },
    state: "starting",
    owner: THIS_PROCESS,
    bytesConfirmed: 0,
    offsetKnown: true,
    finalBytesSent: false,
    startedAt: "",
    updatedAt: "",
    ...extra,
  };
}

test("each content has its own record file, named from its fingerprint, mode 0600 in a 0700 directory", async () => {
  const store = new UploadStore(join(dir, "names"));
  const a = fingerprint();
  const b = fingerprint();
  await store.create(record(a), 1);
  await store.create(record(b), 1);
  assert.deepEqual(readdirSync(store.dir).sort(), [`${recordKey(a)}.1.json`, `${recordKey(b)}.1.json`].sort());
  assert.equal(statSync(store.dir).mode & 0o777, 0o700);
  for (const name of readdirSync(store.dir)) assert.equal(statSync(join(store.dir, name)).mode & 0o777, 0o600);
  // Both record the same path, and each is still found by its content alone.
  assert.equal((await store.history(a)).length, 1);
  assert.equal((await store.history(b))[0].record.fingerprint, b);
  assert.deepEqual(await store.history(fingerprint()), []);
});

test("creating a record number that exists fails without touching it", async () => {
  const store = new UploadStore(join(dir, "exclusive"));
  const fp = fingerprint();
  const results = await Promise.all([store.create(record(fp, { filePath: "/a" }), 1), store.create(record(fp, { filePath: "/b" }), 1)]);
  assert.equal(results.filter(Boolean).length, 1);
  assert.equal((await store.history(fp))[0].record.filePath, results.find(Boolean)!.record.filePath);
  assert.deepEqual(
    readdirSync(store.dir).filter((f) => f.endsWith(".tmp")),
    [],
    "no temporary file is left"
  );
});

test("a takeover is exclusive, names this process as owner, and leaves one record for the upload", async () => {
  const store = new UploadStore(join(dir, "takeover"));
  const fp = fingerprint();
  const entry = (await store.create(record(fp, { state: "in_progress", owner: { pid: 1, id: "gone" } }), 1))!;
  const [x, y] = await Promise.all([store.takeOver(entry), store.takeOver(entry)]);
  assert.equal([x, y].filter(Boolean).length, 1);
  const history = await store.history(fp);
  assert.equal(history.length, 1);
  assert.equal(history[0].seq, 2);
  assert.deepEqual(history[0].record.owner, THIS_PROCESS);
  assert.deepEqual(readdirSync(store.dir), [`${recordKey(fp)}.2.json`]);
});

test("a record that cannot be parsed is reported and left as it is", async () => {
  const store = new UploadStore(join(dir, "corrupt"));
  const fp = fingerprint();
  const entry = (await store.create(record(fp), 1))!;
  writeFileSync(entry.path, "{not json");
  await assert.rejects(store.history(fp), /could not be read as JSON/);
  assert.equal(readFileSync(entry.path, "utf8"), "{not json");
});

test("ownership: this process is never 'another'; a running process is; an exited one is not", async () => {
  assert.equal(ownedByOtherLiveProcess(THIS_PROCESS), false);
  assert.equal(ownedByOtherLiveProcess({ pid: process.pid, id: "another-server" }), true);
  const child = spawn(process.execPath, ["-e", ""], { stdio: "ignore" });
  const pid = child.pid!;
  await new Promise((r) => child.on("exit", r));
  assert.equal(ownedByOtherLiveProcess({ pid, id: "exited" }), false);
});
