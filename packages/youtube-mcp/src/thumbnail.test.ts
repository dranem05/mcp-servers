import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { loadThumbnailFile, MAX_THUMBNAIL_BYTES } from "./thumbnail.js";

const dir = mkdtempSync(join(tmpdir(), "youtube-mcp-thumb-"));
after(() => rmSync(dir, { recursive: true, force: true }));

const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46];
const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d];
const GIF_HEAD = [...Buffer.from("GIF89a")];
const WEBP_HEAD = [...Buffer.from("RIFF"), 0, 0, 0, 0, ...Buffer.from("WEBP")];

function file(name: string, head: number[], totalBytes = head.length): string {
  const buf = Buffer.alloc(totalBytes);
  Buffer.from(head).copy(buf);
  const p = join(dir, name);
  writeFileSync(p, buf);
  return p;
}

test("a JPEG is accepted and reported as image/jpeg", () => {
  const loaded = loadThumbnailFile(file("a.jpg", JPEG_HEAD, 1000));
  assert.equal(loaded.mimeType, "image/jpeg");
  assert.equal(loaded.sizeBytes, 1000);
});

test("a PNG is accepted and reported as image/png", () => {
  const loaded = loadThumbnailFile(file("a.png", PNG_HEAD, 2000));
  assert.equal(loaded.mimeType, "image/png");
  assert.equal(loaded.sizeBytes, 2000);
});

test("the type comes from the signature bytes, not the extension", () => {
  assert.equal(loadThumbnailFile(file("png-named.jpg", PNG_HEAD)).mimeType, "image/png");
  assert.throws(() => loadThumbnailFile(file("webp-named.jpg", WEBP_HEAD)), /not a JPEG or PNG/);
});

test("guard: GIF and WebP are refused", () => {
  assert.throws(() => loadThumbnailFile(file("a.gif", GIF_HEAD)), /not a JPEG or PNG/);
  assert.throws(() => loadThumbnailFile(file("a.webp", WEBP_HEAD)), /not a JPEG or PNG/);
});

test("guard: an empty or truncated file is refused", () => {
  assert.throws(() => loadThumbnailFile(file("empty.png", [])), /not a JPEG or PNG/);
  assert.throws(() => loadThumbnailFile(file("trunc.png", PNG_HEAD.slice(0, 4))), /not a JPEG or PNG/);
});

test("guard: exactly 2 MiB passes, one byte more is refused", () => {
  assert.equal(MAX_THUMBNAIL_BYTES, 2 * 1024 * 1024);
  assert.doesNotThrow(() => loadThumbnailFile(file("max.jpg", JPEG_HEAD, MAX_THUMBNAIL_BYTES)));
  assert.throws(() => loadThumbnailFile(file("over.jpg", JPEG_HEAD, MAX_THUMBNAIL_BYTES + 1)), /2097153 bytes/);
});

test("guard: a missing file is refused", () => {
  assert.throws(() => loadThumbnailFile(join(dir, "does-not-exist.jpg")), /not found/);
});

test("guard: a directory is refused", () => {
  const sub = join(dir, "a-directory.jpg");
  mkdirSync(sub);
  assert.throws(() => loadThumbnailFile(sub), /not a regular file/);
});

test("the returned data is the whole file, the buffer that was checked and is uploaded", () => {
  const p = file("bytes.png", PNG_HEAD, 5000);
  const loaded = loadThumbnailFile(p);
  assert.ok(Buffer.isBuffer(loaded.data));
  assert.equal(loaded.data.length, loaded.sizeBytes);
  assert.ok(loaded.data.equals(readFileSync(p)));
});

test("guard: a relative path is refused, even one that resolves to a valid file", () => {
  const p = file("rel.jpg", JPEG_HEAD, 100);
  assert.throws(() => loadThumbnailFile(relative(process.cwd(), p)), /must be absolute/);
  assert.throws(() => loadThumbnailFile("thumb.jpg"), /must be absolute/);
});
