import { randomBytes } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { API_BASE } from "./http.js";
import { CallLimitError, UploadBudget, withinBudget } from "./video-upload.js";

// captions.insert's documented maximum file size. Larger files fail with
// 503 backendError (up to 100 MiB) or 413 (above).
export const MAX_CAPTION_BYTES = 20 * 1024 * 1024;
// snippet.name is limited to 150 bytes of UTF-8.
export const MAX_CAPTION_NAME_BYTES = 150;

export type CaptionFormat = "srt" | "vtt";

export interface CaptionFile {
  format: CaptionFormat;
  sizeBytes: number;
  /** The bytes that were checked; the same buffer is uploaded. */
  data: Buffer;
}

const NOTHING_SENT = "Nothing was sent.";

// The first cue of a SubRip file: an index line, then a timing line.
const SRT_FIRST_CUE_RE = /^\s*\d+\s*\r?\n\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}\s*-->\s*\d{1,2}:\d{2}:\d{2}[,.]\d{3}/;
const VTT_HEADER_RE = /^WEBVTT(?:[ \t].*)?(?:\r?\n|$)/;
const VTT_TIMING_RE = /\d{2}:\d{2}(?::\d{2})?\.\d{3}\s*-->\s*\d{2}:\d{2}(?::\d{2})?\.\d{3}/;

// Reads a whole file. Injectable so tests can stand in for slow storage.
export type ReadWhole = (path: string) => Promise<Buffer>;

const defaultReadWhole: ReadWhole = (path) => readFile(path);

/**
 * Loads and checks a local caption file before any upload: the path must be
 * absolute, and the file must exist, be a regular file, be non-empty and at
 * most 20 MiB, be valid UTF-8, and be SubRip (.srt) or WebVTT with timed
 * cues. The format is read from the content, not the extension. The API no
 * longer syncs untimed transcripts, so a file without timings is refused.
 *
 * The file is read asynchronously and waited for no longer than the call's
 * budget allows and not past a cancel: a file kept in cloud storage may be
 * fetched on first read, and a blocking read would stall every tool.
 */
export async function loadCaptionFile(
  filePath: string,
  budget: UploadBudget,
  signal: AbortSignal,
  read: ReadWhole = defaultReadWhole
): Promise<CaptionFile> {
  if (!isAbsolute(filePath)) throw new Error(`Caption path must be absolute: ${filePath}. ${NOTHING_SENT}`);
  const limited = async <T>(work: () => Promise<T>, what: string): Promise<T> => {
    try {
      return await withinBudget(work, budget, signal, what);
    } catch (e) {
      if (e instanceof CallLimitError) throw new Error(`${e.message} ${NOTHING_SENT}`);
      throw e;
    }
  };
  let st;
  try {
    st = await limited(() => stat(filePath), "looking up the caption file");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Caption file not found: ${filePath}. ${NOTHING_SENT}`);
    throw e;
  }
  if (!st.isFile()) throw new Error(`Caption path is not a regular file: ${filePath}. ${NOTHING_SENT}`);
  assertSize(st.size);
  let data: Buffer;
  try {
    data = await withinBudget(() => read(filePath), budget, signal, "reading the caption file");
  } catch (e) {
    if (e instanceof CallLimitError) throw new Error(`${e.message} ${NOTHING_SENT}`);
    throw new Error(`Caption file is not readable by this server: ${filePath}. ${NOTHING_SENT}`);
  }
  assertSize(data.length);
  if (data.length === 0) throw new Error(`Caption file is empty: ${filePath}. ${NOTHING_SENT}`);

  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    throw new Error(`Caption file is not valid UTF-8 text: ${filePath}. ${NOTHING_SENT}`);
  }
  const body = text.replace(/^﻿/, "");
  if (VTT_HEADER_RE.test(body)) {
    if (!VTT_TIMING_RE.test(body)) throw new Error(`Caption file is WebVTT but has no timed cue: ${filePath}. ${NOTHING_SENT}`);
    return { format: "vtt", sizeBytes: data.length, data };
  }
  if (SRT_FIRST_CUE_RE.test(body)) return { format: "srt", sizeBytes: data.length, data };
  throw new Error(
    `Caption file is not SubRip (.srt) or WebVTT with timed cues (checked its content, not its extension): ${filePath}. ${NOTHING_SENT}`
  );
}

function assertSize(size: number): void {
  if (size > MAX_CAPTION_BYTES) {
    throw new Error(`Caption file is ${size} bytes; captions.insert accepts at most ${MAX_CAPTION_BYTES} bytes (20 MiB). ${NOTHING_SENT}`);
  }
}

// A BCP-47 language tag as YouTube uses them: en, en-US, pt-BR, zh-Hant, es-419.
const LANGUAGE_RE = /^[A-Za-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/;

export function validateCaptionInput(language: string, name: string): void {
  if (!LANGUAGE_RE.test(language)) {
    throw new Error(`language must be a BCP-47 language tag such as "en" or "en-US", got: ${JSON.stringify(language)}. ${NOTHING_SENT}`);
  }
  const bytes = Buffer.byteLength(name, "utf8");
  if (bytes > MAX_CAPTION_NAME_BYTES) {
    throw new Error(`name is ${bytes} bytes of UTF-8; captions.insert allows at most ${MAX_CAPTION_NAME_BYTES}. ${NOTHING_SENT}`);
  }
}

export interface CaptionInsertRequest {
  url: string;
  contentType: string;
  metadata: { snippet: { videoId: string; language: string; name: string; isDraft?: boolean } };
  body: Buffer;
}

/**
 * The multipart captions.insert request: the snippet as JSON, then the
 * caption file's bytes unchanged.
 */
export function buildCaptionInsert(videoId: string, language: string, name: string, isDraft: boolean | undefined, file: CaptionFile): CaptionInsertRequest {
  const metadata = { snippet: { videoId, language, name, ...(isDraft !== undefined ? { isDraft } : {}) } };
  const boundary = `caption-${randomBytes(12).toString("hex")}`;
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n`),
    Buffer.from(`--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`),
    file.data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return {
    url: `${API_BASE}/upload/youtube/v3/captions?${new URLSearchParams({ uploadType: "multipart", part: "snippet" })}`,
    contentType: `multipart/related; boundary=${boundary}`,
    metadata,
    body,
  };
}

export function captionsListUrl(videoId: string): string {
  return `${API_BASE}/youtube/v3/captions?${new URLSearchParams({ part: "snippet", videoId })}`;
}
