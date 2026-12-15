import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadCaptionFile, MAX_CAPTION_BYTES, validateCaptionInput } from "./captions.js";

const dir = mkdtempSync(join(tmpdir(), "youtube-mcp-captions-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function file(name: string, content: string | Buffer): string {
  const p = join(dir, name);
  writeFileSync(p, content);
  return p;
}

const SRT = "1\r\n00:00:01,000 --> 00:00:02,500\r\nHello\r\n";
const VTT = "WEBVTT\n\n00:01.000 --> 00:02.500\nHello\n";

test("SubRip and WebVTT are recognized by content, including a BOM and CRLF", () => {
  assert.equal(loadCaptionFile(file("a.srt", SRT)).format, "srt");
  assert.equal(loadCaptionFile(file("b.srt", `﻿${SRT}`)).format, "srt");
  assert.equal(loadCaptionFile(file("named.txt", VTT)).format, "vtt");
});

test("guard: untimed text, a WebVTT header without cues, invalid UTF-8 and empty files are refused", () => {
  assert.throws(() => loadCaptionFile(file("plain.srt", "Hello\nworld\n")), /not SubRip/);
  assert.throws(() => loadCaptionFile(file("nocue.vtt", "WEBVTT\n\nNOTE nothing\n")), /no timed cue/);
  assert.throws(() => loadCaptionFile(file("latin1.srt", Buffer.from([0x31, 0x0a, 0xe9, 0xff]))), /not valid UTF-8/);
  assert.throws(() => loadCaptionFile(file("empty.srt", "")), /empty/);
});

test("guard: over 20 MiB, relative and missing paths are refused", () => {
  const big = Buffer.alloc(MAX_CAPTION_BYTES + 1, 0x20);
  Buffer.from(SRT).copy(big);
  assert.throws(() => loadCaptionFile(file("big.srt", big)), /20971521 bytes/);
  assert.throws(() => loadCaptionFile("a.srt"), /must be absolute/);
  assert.throws(() => loadCaptionFile(join(dir, "nope.srt")), /not found/);
});

test("language tags and the 150-byte name limit", () => {
  for (const ok of ["en", "en-US", "pt-BR", "zh-Hant", "es-419"]) assert.doesNotThrow(() => validateCaptionInput(ok, ""));
  for (const bad of ["", "english", "en_US", "e"]) assert.throws(() => validateCaptionInput(bad, ""), /BCP-47/);
  assert.doesNotThrow(() => validateCaptionInput("en", "x".repeat(150)));
  assert.throws(() => validateCaptionInput("en", "x".repeat(151)), /151 bytes/);
});
