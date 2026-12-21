import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCaptionFile as load, MAX_CAPTION_BYTES, validateCaptionInput, type ReadWhole } from "./captions.js";
import { UploadBudget } from "./video-upload.js";

const loadCaptionFile = (path: string) => load(path, new UploadBudget(() => performance.now()), new AbortController().signal);

const dir = mkdtempSync(join(tmpdir(), "youtube-mcp-captions-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, content: string | Buffer): string {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

const SRT = "1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\n";
const VTT = "WEBVTT\n\n00:01.000 --> 00:02.500\nHello\n";

test("SubRip and WebVTT are recognized by content, including a BOM and CRLF", async () => {
  assert.equal((await loadCaptionFile(file("a.srt", SRT))).format, "srt");
  assert.equal((await loadCaptionFile(file("b.srt", `﻿${SRT}`))).format, "srt");
  assert.equal((await loadCaptionFile(file("named.txt", VTT))).format, "vtt");
});

test("guard: untimed text, a WebVTT header without cues, invalid UTF-8 and empty files are refused", async () => {
  await assert.rejects(loadCaptionFile(file("plain.srt", "Hello\nworld\n")), /not SubRip/);
  await assert.rejects(loadCaptionFile(file("nocue.vtt", "WEBVTT\n\nNOTE nothing\n")), /no timed cue/);
  await assert.rejects(loadCaptionFile(file("latin1.srt", Buffer.from([0x31, 0x0a, 0xe9, 0xff]))), /not valid UTF-8/);
  await assert.rejects(loadCaptionFile(file("empty.srt", "")), /empty/);
});

test("guard: over 20 MiB, relative and missing paths are refused", async () => {
  const big = Buffer.alloc(MAX_CAPTION_BYTES + 1, 0x20);
  Buffer.from(SRT).copy(big);
  await assert.rejects(loadCaptionFile(file("big.srt", big)), /20971521 bytes/);
  await assert.rejects(loadCaptionFile("a.srt"), /must be absolute/);
  await assert.rejects(loadCaptionFile(join(dir, "nope.srt")), /not found/);
});

test("language tags and the 150-byte name limit", () => {
  for (const ok of ["en", "en-US", "pt-BR", "zh-Hant", "es-419"]) assert.doesNotThrow(() => validateCaptionInput(ok, ""));
  for (const bad of ["", "english", "en_US", "e"]) assert.throws(() => validateCaptionInput(bad, ""), /BCP-47/);
  assert.doesNotThrow(() => validateCaptionInput("en", "x".repeat(150)));
  assert.throws(() => validateCaptionInput("en", "x".repeat(151)), /151 bytes/);
});

// A read that never finishes, as a file in cloud storage that is not yet
// downloaded can be.
const stalled: ReadWhole = () => new Promise<Buffer>(() => {});

test("a caption read that does not finish is given up when the call's time runs out, leaving the server free", async () => {
  let t = 0;
  const budget = new UploadBudget(() => t);
  t = 45_000 - 1_000 - 50; // 50 ms of the call's budget left
  const started = performance.now();
  await assert.rejects(load(file("slow.srt", SRT), budget, new AbortController().signal, stalled), /time ran out while reading the caption file\. Nothing was sent/);
  assert.ok(performance.now() - started < 5_000);
});

test("a caption read that does not finish is given up when the call is canceled", async () => {
  const ac = new AbortController();
  const p = load(file("cancel.srt", SRT), new UploadBudget(() => performance.now()), ac.signal, stalled);
  setTimeout(() => ac.abort(), 10);
  await assert.rejects(p, /canceled while reading the caption file/);
});
