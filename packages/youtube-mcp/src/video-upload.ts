import { createHash, randomUUID } from "node:crypto";
import { accessSync, constants, openSync, closeSync, readSync, realpathSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, resolve } from "node:path";
import {
  API_BASE,
  apiError,
  assertGoogleApiUrl,
  FetchLike,
  HttpResponseLike,
  NoResponseError,
  readJson,
  send,
} from "./http.js";
import { MAX_DESCRIPTION_LENGTH } from "./video-snippet.js";
import { MAX_TITLE_LENGTH, PRIVACY_STATUSES, PrivacyStatus } from "./video-metadata.js";
import { CLAIMED_ELSEWHERE, claimIsLive, RequestedVideo, StoredVideo, UploadRecord, UploadStore } from "./upload-state.js";

// Limits from the videos resource and videos.insert reference.
export const MAX_VIDEO_BYTES = 256 * 1024 ** 3;
export const MAX_TAGS_LENGTH = 500;

// The resumable protocol needs every chunk but the last to be a multiple of
// 256 KiB, and the same size throughout a session.
export const CHUNK_UNIT_BYTES = 256 * 1024;
export const DEFAULT_CHUNK_MIB = 4;
export const MAX_CHUNK_MIB = 64;

// A scheduled publish time must still be in the future when the upload
// finishes, or YouTube publishes the video at once. Requiring this much lead
// at the start leaves room for an upload spread over several calls; no
// chunk is sent that could still be in flight at publishAt.
export const PUBLISH_AT_MIN_LEAD_MS = 10 * 60_000;

// Time limits for one tool call. MCP clients commonly give up on a request
// after 60 s (the MCP SDK's default request timeout) and send a cancel; each
// call finishes within UPLOAD_BUDGET_MS of starting so its result arrives
// first. Whatever has not been sent by then is left for the next call.
export const UPLOAD_BUDGET_MS = 45_000;
// Kept back at the end of the budget for writing the state file and
// returning the result.
export const FINISH_RESERVE_MS = 1_000;
export const TOKEN_TIMEOUT_MS = 10_000;
export const SESSION_START_TIMEOUT_MS = 15_000;
export const STATUS_QUERY_TIMEOUT_MS = 10_000;
// A request is not started with less time than this left for it.
export const MIN_REQUEST_MS = 2_000;
// A chunk is not started with less time than this left, nor when the last
// chunk's duration says it would not finish in the time left.
export const MIN_CHUNK_MS = 5_000;
// Consecutive transient failures (no response, or HTTP 500/502/503/504)
// after which a call stops and leaves the rest to the next call.
export const MAX_TRANSIENT_FAILURES = 3;
export const RETRY_WAIT_MS = 1_000;

// Tracks one call's budget on a monotonic clock (milliseconds).
export class UploadBudget {
  private readonly end: number;

  constructor(private readonly clock: () => number) {
    this.end = clock() + UPLOAD_BUDGET_MS;
  }

  // Milliseconds left before the reserve.
  left(): number {
    return this.end - FINISH_RESERVE_MS - this.clock();
  }

  // The timeout for a request: `capMs`, cut to the time left, rounded down
  // to a whole millisecond. Undefined when less than MIN_REQUEST_MS is left,
  // meaning the request must not be started.
  requestTimeout(capMs: number): number | undefined {
    const t = Math.floor(Math.min(capMs, this.left()));
    return t >= MIN_REQUEST_MS ? t : undefined;
  }

  // The timeout for a chunk, or undefined when it should not be started:
  // less than MIN_CHUNK_MS is left, or the expected duration (from the last
  // chunk, with a quarter added) does not fit.
  chunkTimeout(expectedMs: number | undefined): number | undefined {
    const t = Math.floor(this.left());
    if (t < MIN_CHUNK_MS) return undefined;
    if (expectedMs !== undefined && expectedMs * 1.25 > t) return undefined;
    return t;
  }

  canWait(ms: number): boolean {
    return this.left() - ms >= MIN_REQUEST_MS;
  }
}

const NOTHING_SENT = "Nothing was sent.";

// Gets an access token within the call's budget and adds it to `secrets`
// for redaction. The OAuth client may refresh the token over the network,
// so the wait is bounded like any request.
export async function tokenWithin(getToken: () => Promise<string>, budget: UploadBudget, secrets: Set<string>): Promise<string> {
  const t = budget.requestTimeout(TOKEN_TIMEOUT_MS);
  if (t === undefined) throw new Error(`This call's time ran out before an access token was available. ${NOTHING_SENT}`);
  let timer: NodeJS.Timeout | undefined;
  try {
    const token = await Promise.race([
      getToken(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Getting an OAuth access token timed out. ${NOTHING_SENT}`)), t);
      }),
    ]);
    secrets.add(token);
    return token;
  } finally {
    clearTimeout(timer);
  }
}

export interface VideoUploadInput {
  filePath: string;
  title: string;
  description?: string;
  tags?: string[];
  categoryId?: string;
  privacyStatus: PrivacyStatus;
  publishAt?: string;
  selfDeclaredMadeForKids: boolean;
  notifySubscribers?: boolean;
  chunkSizeMiB?: number;
}

export interface VideoFile {
  realPath: string;
  sizeBytes: number;
  mtimeMs: number;
  mimeType: string;
  fingerprint: string;
}

// The upload a continue or abandon call names, and the file at that path
// when it can still be read.
export interface Located {
  record: UploadRecord;
  file?: VideoFile;
  fileProblem?: string;
}

// Bytes read from each end of the file for its fingerprint: enough to tell
// different videos apart, cheap for any size.
export const FINGERPRINT_SLICE_BYTES = 1024 * 1024;

function readFully(fd: number, buf: Buffer, position: number): void {
  let off = 0;
  while (off < buf.length) {
    const n = readSync(fd, buf, off, buf.length - off, position + off);
    if (n === 0) throw new Error("the file ended early");
    off += n;
  }
}

// Size plus a SHA-256 of the first and last FINGERPRINT_SLICE_BYTES.
export function fileFingerprint(path: string, size: number): string {
  const fd = openSync(path, "r");
  try {
    const n = Math.min(size, FINGERPRINT_SLICE_BYTES);
    const head = Buffer.alloc(n);
    const tail = Buffer.alloc(n);
    readFully(fd, head, 0);
    readFully(fd, tail, size - n);
    return `${size}:${createHash("sha256").update(head).update(tail).digest("hex")}`;
  } finally {
    closeSync(fd);
  }
}

const VIDEO_MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/x-m4v",
  ".mov": "video/quicktime",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".avi": "video/x-msvideo",
  ".mpg": "video/mpeg",
  ".mpeg": "video/mpeg",
  ".wmv": "video/x-ms-wmv",
  ".flv": "video/x-flv",
  ".3gp": "video/3gpp",
};

/**
 * Checks a local video file before any upload: the path must be absolute
 * (the server's working directory is not the caller's), and the file must
 * exist, be a regular readable file, be non-empty and at most 256 GiB. The
 * content type sent to Google comes from the extension, falling back to
 * application/octet-stream (both accepted by videos.insert); YouTube
 * identifies the format from the bytes either way.
 */
export function checkVideoFile(filePath: string): VideoFile {
  if (!isAbsolute(filePath)) throw new Error(`Video path must be absolute: ${filePath}. ${NOTHING_SENT}`);
  let realPath: string;
  let st;
  try {
    realPath = realpathSync(filePath);
    st = statSync(realPath);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`Video file not found: ${filePath}. ${NOTHING_SENT}`);
    throw new Error(`Video file could not be read: ${filePath} (${(e as NodeJS.ErrnoException).code ?? "error"}). ${NOTHING_SENT}`);
  }
  if (!st.isFile()) throw new Error(`Video path is not a regular file: ${filePath}. ${NOTHING_SENT}`);
  try {
    accessSync(realPath, constants.R_OK);
    closeSync(openSync(realPath, "r"));
  } catch {
    throw new Error(`Video file is not readable by this server: ${filePath}. ${NOTHING_SENT}`);
  }
  if (st.size === 0) throw new Error(`Video file is empty: ${filePath}. ${NOTHING_SENT}`);
  if (st.size > MAX_VIDEO_BYTES) {
    throw new Error(`Video file is ${st.size} bytes; videos.insert accepts at most ${MAX_VIDEO_BYTES} bytes (256 GiB). ${NOTHING_SENT}`);
  }
  let fingerprint: string;
  try {
    fingerprint = fileFingerprint(realPath, st.size);
  } catch {
    throw new Error(`Video file could not be read: ${filePath}. ${NOTHING_SENT}`);
  }
  const mimeType = VIDEO_MIME_BY_EXT[extname(realPath).toLowerCase()] ?? "application/octet-stream";
  return { realPath, sizeBytes: st.size, mtimeMs: st.mtimeMs, mimeType, fingerprint };
}

const ISO_DATE_TIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,9})?)?(?:Z|[+-](\d{2}):(\d{2}))$/;

// Parses an ISO 8601 date-time with an explicit timezone to epoch ms, or
// returns undefined. Calendar fields are range-checked, since Date.parse
// rolls some impossible dates over instead of refusing them.
export function parseZonedDateTime(value: string): number | undefined {
  const m = ISO_DATE_TIME_RE.exec(value);
  if (!m) return undefined;
  const [, y, mo, d, h, mi, s = "0", offH = "0", offM = "0"] = m;
  const month = Number(mo);
  const day = Number(d);
  if (month < 1 || month > 12) return undefined;
  if (day < 1 || day > new Date(Date.UTC(Number(y), month, 0)).getUTCDate()) return undefined;
  if (Number(h) > 23 || Number(mi) > 59 || Number(s) > 59) return undefined;
  if (Number(offH) > 14 || Number(offM) > 59) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
}

// The tag length YouTube counts: each tag's characters, 2 more for a tag
// containing a space (it is sent quoted), and one separator between tags.
export function tagsLength(tags: string[]): number {
  if (tags.length === 0) return 0;
  return tags.reduce((n, t) => n + [...t].length + (/\s/.test(t) ? 2 : 0), 0) + (tags.length - 1);
}

/**
 * Rejects input YouTube would refuse or silently alter, before any request.
 * Returns the publishAt to send, normalized to UTC, when one was given.
 */
export function validateVideoUpload(input: VideoUploadInput, nowMs: number): { publishAt?: string } {
  const { title, description, tags, categoryId, privacyStatus, publishAt, chunkSizeMiB } = input;

  if (title.trim().length === 0) throw new Error(`title must not be empty or whitespace-only. ${NOTHING_SENT}`);
  const titleLength = [...title].length;
  if (titleLength > MAX_TITLE_LENGTH) {
    throw new Error(`title is ${titleLength} characters; YouTube allows at most ${MAX_TITLE_LENGTH}. ${NOTHING_SENT}`);
  }
  if (/[<>]/.test(title)) throw new Error(`title must not contain '<' or '>' (YouTube rejects both). ${NOTHING_SENT}`);

  if (description !== undefined) {
    const length = [...description].length;
    if (length > MAX_DESCRIPTION_LENGTH) {
      throw new Error(`description is ${length} characters; YouTube allows at most ${MAX_DESCRIPTION_LENGTH}. ${NOTHING_SENT}`);
    }
    if (/[<>]/.test(description)) {
      throw new Error(`description must not contain '<' or '>' (YouTube rejects both). ${NOTHING_SENT}`);
    }
  }

  if (tags !== undefined) {
    for (const t of tags) {
      if (t.trim().length === 0) throw new Error(`tags must not contain an empty tag. ${NOTHING_SENT}`);
      if (/[<>,]/.test(t)) throw new Error(`tag ${JSON.stringify(t)} contains '<', '>' or ','; pass each tag as its own array item. ${NOTHING_SENT}`);
    }
    const length = tagsLength(tags);
    if (length > MAX_TAGS_LENGTH) {
      throw new Error(
        `tags total ${length} characters as YouTube counts them (separators count, and a tag with a space counts 2 more); the limit is ${MAX_TAGS_LENGTH}. ${NOTHING_SENT}`
      );
    }
  }

  if (categoryId !== undefined && !/^\d+$/.test(categoryId)) {
    throw new Error(`categoryId must be a numeric YouTube video category ID (e.g. "22"), got: ${JSON.stringify(categoryId)}. ${NOTHING_SENT}`);
  }

  if (!PRIVACY_STATUSES.includes(privacyStatus)) {
    throw new Error(`privacyStatus must be one of ${PRIVACY_STATUSES.join(", ")}, got: ${JSON.stringify(privacyStatus)}. ${NOTHING_SENT}`);
  }

  if (chunkSizeMiB !== undefined && (!Number.isInteger(chunkSizeMiB) || chunkSizeMiB < 1 || chunkSizeMiB > MAX_CHUNK_MIB)) {
    throw new Error(`chunkSizeMiB must be a whole number from 1 to ${MAX_CHUNK_MIB}, got: ${JSON.stringify(chunkSizeMiB)}. ${NOTHING_SENT}`);
  }

  if (publishAt === undefined) return {};
  const at = parseZonedDateTime(publishAt);
  if (at === undefined) {
    throw new Error(
      `publishAt must be an ISO 8601 date-time with a timezone (2026-01-31T15:00:00Z or 2026-01-31T10:00:00-05:00), got: ${JSON.stringify(publishAt)}. ${NOTHING_SENT}`
    );
  }
  if (privacyStatus !== "private") {
    throw new Error(
      `publishAt needs privacyStatus "private": YouTube keeps a scheduled video private until publishAt, then makes it public. Got privacyStatus ${JSON.stringify(privacyStatus)}. ${NOTHING_SENT}`
    );
  }
  if (at - nowMs < PUBLISH_AT_MIN_LEAD_MS) {
    throw new Error(
      `publishAt ${publishAt} is less than ${PUBLISH_AT_MIN_LEAD_MS / 60_000} minutes from now. A time that has passed when the upload finishes publishes the video at once. ${NOTHING_SENT}`
    );
  }
  return { publishAt: new Date(at).toISOString() };
}

// The request that starts a resumable session: the video's metadata, and
// the file's size and type announced in headers.
export interface SessionStartRequest {
  url: string;
  headers: Record<string, string>;
  body: { snippet: Record<string, unknown>; status: Record<string, unknown> };
}

export function buildSessionStart(input: VideoUploadInput, file: VideoFile, publishAt: string | undefined): SessionStartRequest {
  const params = new URLSearchParams({ uploadType: "resumable", part: "snippet,status" });
  if (input.notifySubscribers !== undefined) params.set("notifySubscribers", String(input.notifySubscribers));
  const snippet: Record<string, unknown> = { title: input.title };
  if (input.description !== undefined) snippet.description = input.description;
  if (input.tags !== undefined) snippet.tags = input.tags;
  if (input.categoryId !== undefined) snippet.categoryId = input.categoryId;
  const status: Record<string, unknown> = {
    privacyStatus: input.privacyStatus,
    selfDeclaredMadeForKids: input.selfDeclaredMadeForKids,
  };
  if (publishAt !== undefined) status.publishAt = publishAt;
  return {
    url: `${API_BASE}/upload/youtube/v3/videos?${params}`,
    headers: {
      "Content-Type": "application/json; charset=UTF-8",
      "X-Upload-Content-Length": String(file.sizeBytes),
      "X-Upload-Content-Type": file.mimeType,
    },
    body: { snippet, status },
  };
}

export function chunkBytesFor(input: VideoUploadInput): number {
  return (input.chunkSizeMiB ?? DEFAULT_CHUNK_MIB) * 1024 * 1024;
}

// Parses the Range header of a 308: "bytes=0-N" means N+1 bytes are held;
// no header means none are.
export function receivedFromRange(range: string | null): number | undefined {
  if (range === null) return 0;
  const m = /^bytes=0-(\d+)$/.exec(range.trim());
  return m ? Number(m[1]) + 1 : undefined;
}

const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);

// Why a chunk with `timeoutMs` to run must not start now: it could still be
// in flight at the requested publishAt, and an upload finishing after that
// time publishes the video at once. Undefined when it may start.
export function publishAtBlocks(record: UploadRecord, nowMs: number, timeoutMs: number | undefined): string | undefined {
  const at = record.requested.publishAt;
  if (at === undefined) return undefined;
  if (timeoutMs !== undefined && nowMs + timeoutMs < Date.parse(at)) return undefined;
  return `The scheduled publishAt (${at}) could pass before the next chunk finished, and finishing after it would publish the video at once`;
}

export interface UploaderDeps {
  fetch: FetchLike;
  // Returns a current OAuth access token (refreshing it if needed).
  getToken: () => Promise<string>;
  store: UploadStore;
  clock: () => number;
  sleep: (ms: number) => Promise<void>;
  now: () => Date;
  // Every secret seen (token, session URI) is added here, so the result
  // path can redact it.
  secrets: Set<string>;
}

// What every upload tool result says: whether a video now exists, and what
// to do next.
export type VideoCreated = true | false | "unknown";

const NEXT_CONTINUE = "Call youtube_video_upload_continue with the same filePath to send the rest (it first asks Google how much it holds).";
const NEXT_CHECK =
  "Call youtube_video_upload_continue with the same filePath: it asks Google about this upload and reports the video if one was created.";

function progress(n: number, total: number): string {
  return `${n} of ${total} bytes (${total === 0 ? 0 : Math.floor((n / total) * 100)}%)`;
}

/**
 * Runs video uploads with the resumable protocol, one bounded call at a
 * time. Each call sends what fits in its budget and records progress on
 * disk before and after every request, so a later call can always find out
 * from Google whether the video exists and carry on from the byte Google
 * reports. One call runs at a time per server.
 */
export class VideoUploader {
  private inFlight = false;
  // Identifies this server process in the claims it writes on records.
  private readonly owner = `${process.pid}-${randomUUID()}`;

  constructor(private readonly deps: UploaderDeps) {}

  // The most recent record for `file`, by path or by content.
  private static priorFor(uploads: UploadRecord[], file: VideoFile): UploadRecord | undefined {
    const matches = uploads.filter((r) => r.filePath === file.realPath || r.fingerprint === file.fingerprint);
    return matches[matches.length - 1];
  }

  // The refusal or go-ahead for starting a new upload of `file`, based on
  // what is recorded for it or for a file with the same content.
  // Network-free; used by dry runs too.
  checkCanStart(file: VideoFile, uploadAgain: boolean, uploads: UploadRecord[] = this.deps.store.load()): void {
    const prior = VideoUploader.priorFor(uploads, file);
    if (!prior) return;
    if (claimIsLive(prior, this.owner, this.deps.now().getTime())) throw new Error(CLAIMED_ELSEWHERE);
    const which = `the upload recorded for ${prior.filePath}, started ${prior.startedAt}`;
    if (prior.state === "in_progress") {
      throw new Error(
        `An upload of this file is already in progress (${which}; ${progress(prior.bytesConfirmed, prior.sizeBytes)} confirmed). ` +
          `${NEXT_CONTINUE} Or call youtube_video_upload_abandon to drop it. ${NOTHING_SENT}`
      );
    }
    if (uploadAgain) return;
    if (prior.state === "completed") {
      throw new Error(
        `This file was already uploaded as video ${prior.video?.videoId} (${which}). ` +
          `To create a second video from it on purpose, call again with upload_again: true. ${NOTHING_SENT}`
      );
    }
    if (prior.state === "expired" && prior.finalBytesSent) {
      throw new Error(
        `An earlier upload of this file (${which}) sent its last bytes but its session expired before Google's answer was read, so a video may exist. ` +
          `Check the channel's uploads; to upload again anyway, call again with upload_again: true. ${NOTHING_SENT}`
      );
    }
  }

  private lock(): void {
    if (this.inFlight) {
      throw new Error("Another upload call is still running on this server. Wait for its result, then call again.");
    }
    this.inFlight = true;
  }

  private release(uploadId: string): void {
    try {
      this.deps.store.release(uploadId, this.owner);
    } catch {
      // A claim that cannot be released lapses after CLAIM_STALE_MS.
    }
  }

  private token(budget: UploadBudget): Promise<string> {
    return tokenWithin(this.deps.getToken, budget, this.deps.secrets);
  }

  async start(
    input: VideoUploadInput,
    file: VideoFile,
    publishAt: string | undefined,
    uploadAgain: boolean,
    signal: AbortSignal,
    budget: UploadBudget
  ): Promise<Record<string, unknown>> {
    this.lock();
    let inserted = false;
    const nowIso = this.deps.now().toISOString();
    const record: UploadRecord = {
      uploadId: randomUUID(),
      filePath: file.realPath,
      fingerprint: file.fingerprint,
      sizeBytes: file.sizeBytes,
      mtimeMs: file.mtimeMs,
      mimeType: file.mimeType,
      chunkBytes: chunkBytesFor(input),
      requested: {
        title: input.title,
        privacyStatus: input.privacyStatus,
        ...(publishAt !== undefined ? { publishAt } : {}),
        ...(input.categoryId !== undefined ? { categoryId: input.categoryId } : {}),
        selfDeclaredMadeForKids: input.selfDeclaredMadeForKids,
        ...(input.notifySubscribers !== undefined ? { notifySubscribers: input.notifySubscribers } : {}),
      },
      state: "starting",
      bytesConfirmed: 0,
      offsetKnown: true,
      finalBytesSent: false,
      claim: { owner: this.owner, at: nowIso },
      startedAt: nowIso,
      updatedAt: nowIso,
    };
    try {
      if (signal.aborted) throw new Error(`The call was canceled before anything was sent. No video was created.`);
      const req = buildSessionStart(input, file, publishAt);
      // Recorded before the request, so a cut-off call still leaves a trace;
      // re-checked in the same locked step, since another call or process
      // may have started this file since the first check.
      this.deps.store.insert(record, (uploads) => this.checkCanStart(file, uploadAgain, uploads));
      inserted = true;

      const notStarted = (why: string): Error => {
        record.state = "failed";
        record.detail = `session not started: ${why}`;
        try {
          this.deps.store.put(record);
        } catch {
          // Left as "starting", which also means no video bytes were sent.
        }
        return new Error(`The upload session was not started (${why}). No video bytes were sent and no video was created; calling again is safe.`);
      };

      let token: string;
      try {
        token = await this.token(budget);
      } catch (e) {
        throw notStarted(e instanceof Error ? e.message : String(e));
      }
      const timeout = budget.requestTimeout(SESSION_START_TIMEOUT_MS);
      if (timeout === undefined) throw notStarted("this call's time ran out");
      let res: HttpResponseLike;
      try {
        res = await send(
          this.deps.fetch,
          req.url,
          { method: "POST", headers: { ...req.headers, Authorization: `Bearer ${token}` }, body: JSON.stringify(req.body) },
          timeout,
          signal
        );
      } catch (e) {
        throw notStarted(e instanceof Error ? e.message : String(e));
      }
      if (res.status !== 200 && res.status !== 201) {
        const err = await apiError(res, "Starting the upload session");
        throw notStarted(err.message);
      }
      const location = res.headers.get("location");
      if (!location) throw notStarted("Google's response had no session address");
      try {
        assertGoogleApiUrl(location);
      } catch (e) {
        throw notStarted(e instanceof Error ? e.message : String(e));
      }
      this.deps.secrets.add(location);
      record.sessionUri = location;
      record.state = "in_progress";
      try {
        this.deps.store.put(record);
      } catch (e) {
        throw notStarted(`the session could not be recorded: ${e instanceof Error ? e.message : String(e)}`);
      }

      return await this.pump(record, token, signal, budget, true);
    } finally {
      if (inserted) this.release(record.uploadId);
      this.inFlight = false;
    }
  }

  // Finds the upload a continue or abandon call names, before looking at
  // the file: by the file's real path, then by its content (a moved file),
  // then by the path as given (a file that is gone). Network-free.
  find(filePath: string): Located {
    if (!isAbsolute(filePath)) throw new Error(`Video path must be absolute: ${filePath}. ${NOTHING_SENT}`);
    let file: VideoFile | undefined;
    let fileProblem: string | undefined;
    try {
      file = checkVideoFile(filePath);
    } catch (e) {
      fileProblem = (e instanceof Error ? e.message : String(e)).replace(` ${NOTHING_SENT}`, "");
    }
    const uploads = this.deps.store.load();
    const latest = (match: (r: UploadRecord) => boolean): UploadRecord | undefined => uploads.filter(match).at(-1);
    const given = new Set([resolve(filePath)]);
    try {
      // The recorded path has symlinks resolved; a missing file's directory may still resolve.
      given.add(join(realpathSync(dirname(filePath)), basename(filePath)));
    } catch {
      // The directory is gone too.
    }
    const record =
      (file && (latest((r) => r.filePath === file.realPath) ?? latest((r) => r.fingerprint === file.fingerprint))) ??
      latest((r) => given.has(r.filePath));
    if (!record) {
      throw new Error(`${fileProblem ? `${fileProblem}. ` : ""}No upload of this file is recorded on this server. ${NOTHING_SENT}`);
    }
    return { record, file, fileProblem };
  }

  // Whether a continue call may send the rest of the file, or only ask
  // Google how far the upload got. Throws the refusal the real call gives.
  plan(found: Located): { sendBytes: true } | { sendBytes: false; because: string } {
    const { record, file, fileProblem } = found;
    const unchanged =
      file !== undefined &&
      file.sizeBytes === record.sizeBytes &&
      file.mtimeMs === record.mtimeMs &&
      file.fingerprint === record.fingerprint;
    if (unchanged) return { sendBytes: true };
    const why = file
      ? "The file has changed since this upload began (size, modification time or content differs)"
      : `The file can no longer be read at this path (${fileProblem})`;
    // Once the last bytes were sent the video may exist whatever became of
    // the file; only Google's answer is needed.
    if (record.finalBytesSent) return { sendBytes: false, because: why };
    throw new Error(
      `${why}, so its remaining bytes would not match what was sent. Call youtube_video_upload_abandon, then start again. ${NOTHING_SENT}`
    );
  }

  // What a continue call would do now, without doing it.
  dryContinue(filePath: string, budget: UploadBudget): Record<string, unknown> {
    const found = this.find(filePath);
    const { record } = found;
    const recorded = VideoUploader.settledResult(record) ?? {
      state: record.state,
      videoCreated: record.finalBytesSent ? "unknown" : false,
      bytesConfirmed: record.bytesConfirmed,
      totalBytes: record.sizeBytes,
      confirmedCountIsCurrent: record.offsetKnown,
    };
    const base = { dry_run: true, nothing_sent: true, recorded };
    if (record.state !== "in_progress") return { ...base, would: `send nothing: this upload is ${record.state}` };
    if (claimIsLive(record, this.owner, this.deps.now().getTime())) throw new Error(CLAIMED_ELSEWHERE);
    const plan = this.plan(found);
    const query = { step: "ask Google how many bytes it holds", method: "PUT", headers: { "Content-Range": `bytes */${record.sizeBytes}` } };
    const queries = record.offsetKnown ? [] : [query];
    const noBytes = record.offsetKnown ? "send no video bytes" : "only ask Google how far the upload got, sending no video bytes";
    if (!plan.sendBytes) return { ...base, would: noBytes, because: plan.because, would_send: queries };
    const blocked = publishAtBlocks(record, this.deps.now().getTime(), budget.chunkTimeout(undefined));
    if (blocked) return { ...base, would: noBytes, because: blocked, would_send: queries };
    return {
      ...base,
      would: record.finalBytesSent
        ? "ask Google whether the upload completed (its last bytes were already sent), and send the rest only if Google holds less than the whole file"
        : "send the rest of the file from the byte Google holds, while the call's time allows",
      would_send: [...queries, { step: "send the remaining bytes in chunks", method: "PUT", chunkBytes: record.chunkBytes }],
    };
  }

  // The result for a record whose state needs no request to report.
  static settledResult(record: UploadRecord): Record<string, unknown> | undefined {
    switch (record.state) {
      case "completed":
        return completedResult(record);
      case "starting":
      case "failed":
        return {
          state: record.state,
          videoCreated: false,
          ...(record.detail ? { detail: record.detail } : {}),
          note: "This upload did not complete, so no video was created from it. A new youtube_video_upload call may start it again.",
        };
      case "abandoned":
        return { state: "abandoned", videoCreated: false, note: "This upload was abandoned before it completed; no video was created from it." };
      case "expired":
        return record.finalBytesSent
          ? {
              state: "expired",
              videoCreated: "unknown",
              note: "The session expired after the last bytes were sent and before Google's answer was read, so a video may exist. Check the channel's uploads.",
            }
          : { state: "expired", videoCreated: false, note: "The session expired before the upload completed; no video was created. Start again with youtube_video_upload." };
      default:
        return undefined;
    }
  }

  async continueUpload(filePath: string, signal: AbortSignal, budget: UploadBudget): Promise<Record<string, unknown>> {
    this.lock();
    let claimed: string | undefined;
    try {
      const found = this.find(filePath);
      const settled = VideoUploader.settledResult(found.record);
      if (settled) return settled;
      found.record = this.deps.store.claim(found.record.uploadId, this.owner);
      claimed = found.record.uploadId;
      const record = found.record;
      const nowSettled = VideoUploader.settledResult(record);
      if (nowSettled) return nowSettled;
      const plan = this.plan(found);
      const token = await this.token(budget);
      if (!plan.sendBytes) record.offsetKnown = false;
      // A moved file is read from where it is now.
      const out = await this.pump(record, token, signal, budget, plan.sendBytes, found.file?.realPath);
      if (!plan.sendBytes && out.state === "in_progress") {
        out.error = `${plan.because}, so the rest of the file was not sent. Call youtube_video_upload_abandon, then start again.`;
      }
      return out;
    } finally {
      if (claimed) this.release(claimed);
      this.inFlight = false;
    }
  }

  async abandon(filePath: string, signal: AbortSignal, budget: UploadBudget): Promise<Record<string, unknown>> {
    this.lock();
    let claimed: string | undefined;
    try {
      let record = this.find(filePath).record;
      if (record.state === "in_progress" || record.state === "starting") {
        record = this.deps.store.claim(record.uploadId, this.owner);
        claimed = record.uploadId;
      }
      if (record.state === "completed") {
        throw new Error(`This upload completed as video ${record.video?.videoId}; there is nothing to abandon. ${NOTHING_SENT}`);
      }
      if (record.state !== "in_progress" && record.state !== "starting") {
        return { ...VideoUploader.settledResult(record), note: `Nothing to abandon: this upload is already ${record.state}.` };
      }
      // While no request carrying the last byte has gone out, the upload
      // cannot have completed, so it can be dropped without asking Google.
      if (record.state === "in_progress" && record.finalBytesSent) {
        const token = await this.token(budget);
        record.offsetKnown = false;
        const out = await this.pump(record, token, signal, budget, false);
        if (out.state !== "in_progress" || !record.offsetKnown) {
          if (out.state === "completed") {
            out.note = "The upload had already completed, so it was not abandoned: the video exists.";
          } else if (out.state === "in_progress") {
            out.error = `Could not confirm with Google that the upload is incomplete, so it was not abandoned (a video may exist). Try again. ${out.error ?? ""}`.trim();
          }
          return out;
        }
      }
      record.state = "abandoned";
      delete record.sessionUri;
      record.finalBytesSent = false;
      this.deps.store.put(record);
      return {
        state: "abandoned",
        videoCreated: false,
        bytesConfirmed: record.bytesConfirmed,
        totalBytes: record.sizeBytes,
        note: "The upload never completed, so no video was created. Its session is left to expire at Google; this server will not send to it again. A new youtube_video_upload call may start the file again.",
      };
    } finally {
      if (claimed) this.release(claimed);
      this.inFlight = false;
    }
  }

  // Sends the file from the byte Google holds, a chunk at a time, while the
  // budget allows; or, with sendBytes false, only asks Google how far the
  // upload got. The record is saved before each request (marking the offset
  // unknown) and after each answer, so an interruption at any point leaves
  // a record the next call can resolve with a status query.
  private async pump(
    record: UploadRecord,
    token: string,
    signal: AbortSignal,
    budget: UploadBudget,
    sendBytes: boolean,
    readPath: string = record.filePath
  ): Promise<Record<string, unknown>> {
    const uri = record.sessionUri;
    if (!uri) throw new Error("This upload has no session recorded. Abandon it and start again.");
    this.deps.secrets.add(uri);
    let failures = 0;
    let lastError: string | undefined;
    let msPerByte: number | undefined;
    const auth = { Authorization: `Bearer ${token}` };

    const stop = (why: string): Record<string, unknown> => inProgressResult(record, why, lastError);

    // Anything thrown below (reading the file, writing the state file) still
    // ends in a result that says whether a video exists and what to do next.
    try {
      for (;;) {
        if (signal.aborted) return stop("the call was canceled");
        if (!sendBytes && record.offsetKnown) return stop("only Google's status was read");

        let res: HttpResponseLike;
        let sentFinal = false;
        let sentBytes = 0;
        const started = this.deps.clock();
        try {
          if (!record.offsetKnown) {
            const t = budget.requestTimeout(STATUS_QUERY_TIMEOUT_MS);
            if (t === undefined) return stop("this call's time ran out");
            res = await send(
              this.deps.fetch,
              uri,
              { method: "PUT", headers: { ...auth, "Content-Length": "0", "Content-Range": `bytes */${record.sizeBytes}` } },
              t,
              signal
            );
          } else {
            const start = record.bytesConfirmed;
            const end = Math.min(start + record.chunkBytes, record.sizeBytes);
            const expected = msPerByte === undefined ? undefined : msPerByte * (end - start);
            const t = budget.chunkTimeout(expected);
            if (t === undefined) return stop("this call's time ran out");
            const blocked = publishAtBlocks(record, this.deps.now().getTime(), t);
            if (blocked) {
              return { ...stop("the next chunk could still be in flight at publishAt"), error: `${blocked}, so it was not sent. Call youtube_video_upload_abandon, then start again with a later publishAt.` };
            }
            const chunk = await readRange(readPath, start, end);
            sentFinal = end === record.sizeBytes;
            sentBytes = end - start;
            record.offsetKnown = false;
            if (sentFinal) record.finalBytesSent = true;
            this.deps.store.put(record);
            res = await send(
              this.deps.fetch,
              uri,
              {
                method: "PUT",
                headers: { ...auth, "Content-Type": record.mimeType, "Content-Range": `bytes ${start}-${end - 1}/${record.sizeBytes}` },
                body: chunk,
              },
              t,
              signal
            );
          }
        } catch (e) {
          if (e instanceof NoResponseError) {
            record.offsetKnown = false;
            this.deps.store.put(record);
            if (e.kind === "canceled") return stop("the call was canceled");
            lastError = e.message;
            failures++;
            if (failures >= MAX_TRANSIENT_FAILURES) return stop(`${failures} requests in a row got no response`);
            if (budget.canWait(RETRY_WAIT_MS)) await this.deps.sleep(RETRY_WAIT_MS);
            continue;
          }
          throw e;
        }

        if (res.status === 200 || res.status === 201) {
          let body: any;
          try {
            body = await readJson(res);
          } catch (e) {
            // The status line proves the upload completed; a status query on
            // the session repeats the video's details, so the session is kept.
            record.finalBytesSent = true;
            record.offsetKnown = false;
            try {
              this.deps.store.put(record);
            } catch {
              // The record on disk already shows the last bytes sent or the offset unknown.
            }
            return {
              state: "completed",
              videoCreated: true,
              note: `Google confirmed the upload (HTTP ${res.status}), but its response could not be read (${e instanceof Error ? e.message : String(e)}), so the video's id and stored settings are not known yet.`,
              next: "Call youtube_video_upload_continue with the same filePath to read them from Google. Do not upload the file again.",
            };
          }
          const id = typeof body?.id === "string" ? body.id : undefined;
          record.state = "completed";
          delete record.sessionUri;
          record.finalBytesSent = false;
          record.offsetKnown = true;
          record.bytesConfirmed = record.sizeBytes;
          record.video = {
            videoId: id ?? "",
            privacyStatus: body?.status?.privacyStatus,
            uploadStatus: body?.status?.uploadStatus,
            publishAt: body?.status?.publishAt,
            title: body?.snippet?.title,
          };
          try {
            this.deps.store.put(record);
          } catch (e) {
            // The record on disk still has the session, so a continue call
            // finds the video with a status query.
            return { ...completedResult(record), recordNotSaved: e instanceof Error ? e.message : String(e) };
          }
          return completedResult(record);
        }

        if (res.status === 308) {
          const held = receivedFromRange(res.headers.get("range"));
          if (held === undefined || held > record.sizeBytes) {
            lastError = "Google's progress report could not be read";
            return stop("Google's progress report could not be read");
          }
          if (sentBytes > 0) {
            msPerByte = (this.deps.clock() - started) / sentBytes;
          }
          record.bytesConfirmed = held;
          record.offsetKnown = true;
          // Google holds less than the whole file, so the upload is not
          // complete and no video exists yet.
          if (held < record.sizeBytes) record.finalBytesSent = false;
          this.deps.store.put(record);
          failures = 0;
          if (held === record.sizeBytes) {
            record.offsetKnown = false;
            return stop("Google holds every byte but has not yet confirmed the video");
          }
          continue;
        }

        if (res.status === 404 || res.status === 410) {
          record.state = "expired";
          delete record.sessionUri;
          this.deps.store.put(record);
          return VideoUploader.settledResult(record)!;
        }

        const err = await apiError(res, sentBytes > 0 ? "Sending video bytes" : "Reading the upload's progress");
        if (TRANSIENT_STATUSES.has(res.status)) {
          record.offsetKnown = false;
          this.deps.store.put(record);
          lastError = err.message;
          failures++;
          if (failures >= MAX_TRANSIENT_FAILURES) return stop(`${failures} requests in a row failed`);
          if (budget.canWait(RETRY_WAIT_MS)) await this.deps.sleep(RETRY_WAIT_MS);
          continue;
        }
        // Authorization and rate problems leave the session usable for a
        // later call once fixed.
        if (res.status === 401 || res.status === 403 || res.status === 429) {
          record.offsetKnown = false;
          this.deps.store.put(record);
          lastError = err.message;
          return stop("Google refused the request; the session is kept for a later call");
        }
        // Any other answer is a definite refusal of this request: the upload
        // did not complete, and the session is not used again.
        record.state = "failed";
        record.detail = err.message;
        delete record.sessionUri;
        record.finalBytesSent = false;
        this.deps.store.put(record);
        return { ...VideoUploader.settledResult(record)!, error: err.message };
      }
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      return stop("an unexpected error stopped the call");
    }
  }
}

async function readRange(path: string, start: number, end: number): Promise<Uint8Array> {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(end - start);
    let off = 0;
    while (off < buf.length) {
      const { bytesRead } = await fh.read(buf, off, buf.length - off, start + off);
      if (bytesRead === 0) throw new Error("The video file is shorter than when the upload began; abandon this upload and start again.");
      off += bytesRead;
    }
    return buf;
  } finally {
    await fh.close();
  }
}

function inProgressResult(record: UploadRecord, why: string, lastError: string | undefined): Record<string, unknown> {
  const created: VideoCreated = record.finalBytesSent ? "unknown" : false;
  return {
    state: "in_progress",
    videoCreated: created,
    stoppedBecause: why,
    bytesConfirmed: record.offsetKnown ? record.bytesConfirmed : undefined,
    bytesConfirmedBeforeLastRequest: record.offsetKnown ? undefined : record.bytesConfirmed,
    totalBytes: record.sizeBytes,
    ...(lastError ? { lastError } : {}),
    next: created === "unknown" ? NEXT_CHECK : NEXT_CONTINUE,
    note:
      created === "unknown"
        ? "The last bytes were sent but Google's answer was not read, so the video may exist."
        : "The upload is not complete, so no video exists yet. The session is recorded on this server; nothing is lost by stopping here.",
  };
}

// Compares what Google stored with what was asked for.
export function storedMismatches(requested: RequestedVideo, stored: StoredVideo | undefined): string[] {
  const out: string[] = [];
  if (!stored || stored.privacyStatus === undefined) {
    out.push("Google's response did not include the video's status, so the stored privacy and publish time are unconfirmed; read them back with youtube_video_get.");
    return out;
  }
  if (stored.privacyStatus !== requested.privacyStatus) {
    out.push(
      `YouTube stored privacyStatus "${stored.privacyStatus}", not "${requested.privacyStatus}" as requested. ` +
        "One known cause is an API project that has not passed YouTube's API audit, whose uploads are locked to private. Change it in YouTube Studio if needed."
    );
  }
  const wantAt = requested.publishAt === undefined ? undefined : Date.parse(requested.publishAt);
  const gotAt = stored.publishAt ? Date.parse(stored.publishAt) : undefined;
  if (wantAt !== gotAt) {
    out.push(
      wantAt === undefined
        ? `YouTube stored publishAt ${stored.publishAt}, though none was requested.`
        : gotAt === undefined
          ? `YouTube stored no publishAt, though ${requested.publishAt} was requested: the video is not scheduled.`
          : `YouTube stored publishAt ${stored.publishAt}, not ${requested.publishAt} as requested.`
    );
  }
  return out;
}

function completedResult(record: UploadRecord): Record<string, unknown> {
  const v = record.video;
  const mismatches = storedMismatches(record.requested, v);
  return {
    state: "completed",
    videoCreated: true,
    videoId: v?.videoId || undefined,
    title: v?.title,
    privacyStatus: v?.privacyStatus,
    uploadStatus: v?.uploadStatus,
    publishAt: v?.publishAt,
    requested: { privacyStatus: record.requested.privacyStatus, publishAt: record.requested.publishAt },
    uploadedBytes: record.sizeBytes,
    ...(mismatches.length ? { storedDiffersFromRequested: mismatches } : {}),
    ...(v?.videoId ? {} : { warning: "Google confirmed the upload but its response had no video id. Find the video in the channel's uploads; do not upload again." }),
  };
}
