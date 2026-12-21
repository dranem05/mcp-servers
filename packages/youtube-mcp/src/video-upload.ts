import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, open, realpath, stat } from "node:fs/promises";
import { extname, isAbsolute } from "node:path";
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
import {
  Owner,
  ownedByOtherLiveProcess,
  recordKey,
  RequestedVideo,
  StoredRecord,
  StoredVideo,
  THIS_PROCESS,
  thisOwner,
  UploadRecord,
  UploadStore,
} from "./upload-state.js";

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
// Kept back at the end of the budget for writing the upload record and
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

  // Milliseconds left until the call must have returned, the reserve
  // included. Writing the upload record is what the reserve is for.
  leftToEnd(): number {
    return this.end - this.clock();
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

const NEVER_CANCELED = new AbortController().signal;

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

// A step that ran out of the call's time or was canceled before it ended.
export class CallLimitError extends Error {
  constructor(
    readonly canceled: boolean,
    message: string
  ) {
    super(message);
    this.name = "CallLimitError";
  }
}

/**
 * Waits for `work` no longer than the call's budget allows and not past a
 * cancel. Used for reads of the video file, which can block for a long
 * time (a file kept in cloud storage is fetched on first read), and for
 * reads and writes of upload records. The work itself is not stopped, but
 * the call moves on and reports why. With `toEnd`, the wait may use the
 * reserve at the end of the budget too.
 */
export async function withinBudget<T>(
  work: () => Promise<T>,
  budget: UploadBudget,
  signal: AbortSignal,
  what: string,
  toEnd = false
): Promise<T> {
  if (signal.aborted) throw new CallLimitError(true, `The call was canceled before ${what}.`);
  const ms = Math.floor(toEnd ? budget.leftToEnd() : budget.left());
  if (ms <= 0) throw new CallLimitError(false, `This call's time ran out before ${what}.`);
  const p = work();
  p.catch(() => {});
  let timer: NodeJS.Timeout | undefined;
  let onAbort: (() => void) | undefined;
  try {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new CallLimitError(false, `This call's time ran out while ${what}.`)), ms);
        onAbort = () => reject(new CallLimitError(true, `The call was canceled while ${what}.`));
        signal.addEventListener("abort", onAbort, { once: true });
      }),
    ]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener("abort", onAbort);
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
  // Which file this is on its file system, as stat reports it when the
  // call looked the path up. A different file put at the path later has a
  // different identity even when its size and modification time match.
  dev: number;
  ino: number;
  mimeType: string;
  fingerprint: string;
}

// Reads `length` bytes of the file at `path` from `position`.
export type ReadAt = (path: string, position: number, length: number) => Promise<Buffer>;

export const defaultReadAt: ReadAt = async (path, position, length) => {
  const fh = await open(path, "r");
  try {
    const buf = Buffer.alloc(length);
    let off = 0;
    while (off < length) {
      const { bytesRead } = await fh.read(buf, off, length - off, position + off);
      if (bytesRead === 0) throw new Error("The video file is shorter than expected; it may have changed.");
      off += bytesRead;
    }
    return buf;
  } finally {
    await fh.close();
  }
};

// Bytes read from each end of the file for its fingerprint: enough to tell
// different videos apart, cheap for any size.
export const FINGERPRINT_SLICE_BYTES = 1024 * 1024;

// Size plus a SHA-256 of the first and last FINGERPRINT_SLICE_BYTES.
export async function fileFingerprint(path: string, size: number, readAt: ReadAt = defaultReadAt): Promise<string> {
  const n = Math.min(size, FINGERPRINT_SLICE_BYTES);
  const head = await readAt(path, 0, n);
  const tail = await readAt(path, size - n, n);
  return `${size}:${createHash("sha256").update(head).update(tail).digest("hex")}`;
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
 * Checks a local video file before any upload and fingerprints it, within
 * the call's budget: the path must be absolute (the server's working
 * directory is not the caller's), and the file must exist, be a regular
 * readable file, be non-empty and at most 256 GiB. The content type sent to
 * Google comes from the extension, falling back to application/octet-stream
 * (both accepted by videos.insert); YouTube identifies the format from the
 * bytes either way.
 */
export async function inspectVideoFile(
  filePath: string,
  budget: UploadBudget,
  signal: AbortSignal,
  readAt: ReadAt = defaultReadAt
): Promise<VideoFile> {
  if (!isAbsolute(filePath)) throw new Error(`Video path must be absolute: ${filePath}. ${NOTHING_SENT}`);
  const limited = async <T>(work: () => Promise<T>, what: string): Promise<T> => {
    try {
      return await withinBudget(work, budget, signal, what);
    } catch (e) {
      if (e instanceof CallLimitError) throw new Error(`${e.message} ${NOTHING_SENT}`);
      throw e;
    }
  };
  let realPath: string;
  let st;
  try {
    realPath = await limited(() => realpath(filePath), "looking up the video file");
    st = await limited(() => stat(realPath), "looking up the video file");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") throw new Error(`Video file not found: ${filePath}. ${NOTHING_SENT}`);
    if (code) throw new Error(`Video file could not be read: ${filePath} (${code}). ${NOTHING_SENT}`);
    throw e;
  }
  if (!st.isFile()) throw new Error(`Video path is not a regular file: ${filePath}. ${NOTHING_SENT}`);
  try {
    await withinBudget(() => access(realPath, constants.R_OK), budget, signal, "checking the video file is readable");
  } catch (e) {
    if (e instanceof CallLimitError) throw new Error(`${e.message} ${NOTHING_SENT}`);
    throw new Error(`Video file is not readable by this server: ${filePath}. ${NOTHING_SENT}`);
  }
  if (st.size === 0) throw new Error(`Video file is empty: ${filePath}. ${NOTHING_SENT}`);
  if (st.size > MAX_VIDEO_BYTES) {
    throw new Error(`Video file is ${st.size} bytes; videos.insert accepts at most ${MAX_VIDEO_BYTES} bytes (256 GiB). ${NOTHING_SENT}`);
  }
  let fingerprint: string;
  try {
    fingerprint = await withinBudget(() => fileFingerprint(realPath, st.size, readAt), budget, signal, "reading the video file to identify its content");
  } catch (e) {
    if (e instanceof CallLimitError) throw new Error(`${e.message} ${NOTHING_SENT}`);
    throw new Error(`Video file could not be read: ${filePath}. ${NOTHING_SENT}`);
  }
  const mimeType = VIDEO_MIME_BY_EXT[extname(realPath).toLowerCase()] ?? "application/octet-stream";
  return { realPath, sizeBytes: st.size, mtimeMs: st.mtimeMs, dev: st.dev, ino: st.ino, mimeType, fingerprint };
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
  readAt: ReadAt;
  // Every secret seen (token, session URI) is added here, so the result
  // path can redact it.
  secrets: Set<string>;
}

// What every upload tool result says: whether a video now exists, and what
// to do next.
export type VideoCreated = true | false | "unknown";

const NEXT_CONTINUE =
  "Call youtube_video_upload_continue with the same filePath to send the rest from the byte Google last confirmed (it first asks Google how much it holds when that is not known).";
const NEXT_CHECK =
  "Call youtube_video_upload_continue with the same filePath: it asks Google about this upload and reports the video if one was created.";

// How to find a video whose id was not read before its upload session
// expired: the session can no longer answer, so only the channel can.
const FIND_UNREAD_VIDEO =
  "Find the video among the channel's uploads with youtube_channel_uploads (newest first) or in YouTube Studio.";

function progress(n: number, total: number): string {
  return `${n} of ${total} bytes (${total === 0 ? 0 : Math.floor((n / total) * 100)}%)`;
}

// The refusal for an upload another live process may own. When that process
// could not be confirmed as the owner, the record file is named so that a
// record left by an exited owner whose pid was reused can still be removed.
function heldElsewhere(entry: StoredRecord, live: "running" | "unverified"): Error {
  const owner: Owner = entry.record.owner;
  if (live === "unverified") {
    return new Error(
      `This upload belongs to server process pid ${owner.pid}, and a process with that pid is running, but whether it is that server process could not be verified, so this one will not send into its session. ` +
        `If it is, continue the upload from the client session that started it. If it is not (the owner exited and its pid was reused), remove the record file ${entry.path} by hand to drop this upload, ` +
        `after checking the channel for a video if its last bytes may have been sent. ${NOTHING_SENT}`
    );
  }
  return new Error(
    `This upload belongs to another server process (pid ${owner.pid}) that is still running, so this one will not send into its session. ` +
      `Continue it from the client session that started it, or call again after that process has exited. ${NOTHING_SENT}`
  );
}

// Throws the refusal when another live process may own the record.
async function refuseIfHeldElsewhere(entry: StoredRecord): Promise<void> {
  const live = await ownedByOtherLiveProcess(entry.record.owner);
  if (live) throw heldElsewhere(entry, live);
}

const RUNNING_HERE = "Another call in this server process is running an upload of this content. Wait for its result, then call again. Nothing was sent.";

// Content keys with a call running in this process, so two server instances
// in one process never run the same upload at once.
const runningHere = new Set<string>();

/**
 * Runs video uploads with the resumable protocol, one bounded call at a
 * time. Each call sends what fits in its budget and records progress on
 * disk before and after every request, so a later call can always find out
 * from Google whether the video exists and carry on from the byte Google
 * reports. One call runs at a time per server.
 */
export class VideoUploader {
  private inFlight = false;

  constructor(private readonly deps: UploaderDeps) {}

  // Runs one call. `hold` marks the content as being run by this process,
  // and refuses if another call here already runs it.
  private async run<T>(fn: (hold: (file: VideoFile) => void) => Promise<T>): Promise<T> {
    if (this.inFlight) {
      throw new Error("Another upload call is still running on this server. Wait for its result, then call again.");
    }
    this.inFlight = true;
    let held: string | undefined;
    try {
      return await fn((file) => {
        const key = recordKey(file.fingerprint);
        if (runningHere.has(key)) throw new Error(RUNNING_HERE);
        runningHere.add(key);
        held = key;
      });
    } finally {
      this.inFlight = false;
      if (held) runningHere.delete(held);
    }
  }

  // Waits for a read or write of upload records within the call's time,
  // reserve included. A write is not cut short by a cancel, since a record
  // write that has begun is better finished; a read passes the call's
  // signal and stops waiting on cancel. A write given up on still completes
  // in the background, after which the store applies later writes in order.
  private disk<T>(budget: UploadBudget, what: string, work: () => Promise<T>, signal: AbortSignal = NEVER_CANCELED): Promise<T> {
    return withinBudget(work, budget, signal, what, true);
  }

  // Every record for this content, with any session URI added to the
  // secrets to redact.
  async history(file: VideoFile, budget: UploadBudget, signal: AbortSignal): Promise<StoredRecord[]> {
    let found: StoredRecord[];
    try {
      found = await this.disk(budget, "reading the upload records", () => this.deps.store.history(file.fingerprint), signal);
    } catch (e) {
      if (e instanceof CallLimitError) throw new Error(`${e.message} ${NOTHING_SENT}`);
      throw e;
    }
    for (const f of found) if (f.record.sessionUri) this.deps.secrets.add(f.record.sessionUri);
    return found;
  }

  // The current record for the content of `file`. Throws when there is
  // none: a record is found by content only, never by path.
  private async current(file: VideoFile, budget: UploadBudget, signal: AbortSignal): Promise<StoredRecord> {
    const latest = (await this.history(file, budget, signal)).at(-1);
    if (!latest) {
      throw new Error(
        `No upload of this file's content is recorded on this server. Uploads are found by content (size and a hash of the first and last MiB), not by path, so a different file now at this path, or a file whose start or end changed, is not matched. ${NOTHING_SENT}`
      );
    }
    return latest;
  }

  // Makes this process the owner of the record, taking it over when its
  // owner has exited; refuses while another live process owns it.
  private async own(entry: StoredRecord, budget: UploadBudget): Promise<StoredRecord> {
    const owner = entry.record.owner;
    if (owner.id === THIS_PROCESS.id) return entry;
    await refuseIfHeldElsewhere(entry);
    let taken: StoredRecord | undefined;
    try {
      taken = await this.disk(budget, "taking the upload over", () => this.deps.store.takeOver(entry));
    } catch (e) {
      if (e instanceof CallLimitError) throw new Error(`${e.message} ${NOTHING_SENT}`);
      throw e;
    }
    if (!taken) throw new Error(`Another server process took over this upload, or started a new one of the same content, at the same moment. Call again. ${NOTHING_SENT}`);
    return taken;
  }

  // The refusal for starting a new upload of `file`, based on every record
  // for its content. Network-free; used by dry runs too.
  async refuseStart(file: VideoFile, uploadAgain: boolean, history: StoredRecord[]): Promise<void> {
    const latest = history.at(-1)?.record;
    if (latest && (latest.state === "in_progress" || (latest.state === "starting" && (await ownedByOtherLiveProcess(latest.owner))))) {
      throw new Error(
        `An upload of this file's content is already in progress (the upload recorded for ${latest.filePath}, started ${latest.startedAt}; ` +
          `${progress(latest.bytesConfirmed, latest.sizeBytes)} confirmed). ${NEXT_CONTINUE} Or call youtube_video_upload_abandon to drop it. ${NOTHING_SENT}`
      );
    }
    // A new record would become the one continue acts on, leaving this
    // video's id unreadable, so even upload_again waits until it is read.
    for (const { record: r } of history) {
      if (r.state === "completed_id_unknown" && r.sessionUri) {
        throw new Error(
          `This file's content was already uploaded (the upload recorded for ${r.filePath}, started ${r.startedAt}); Google confirmed the video but its id has not been read yet. ` +
            `Call youtube_video_upload_continue with this filePath first to read it. upload_again can create another video from this content once the id is read or the upload session has expired. ${NOTHING_SENT}`
        );
      }
    }
    if (uploadAgain) return;
    for (const { record: r } of [...history].reverse()) {
      const which = `the upload recorded for ${r.filePath}, started ${r.startedAt}`;
      const again = `To create another video from it on purpose, call again with upload_again: true. ${NOTHING_SENT}`;
      if (r.state === "completed") throw new Error(`This file's content was already uploaded as video ${r.video?.videoId} (${which}). ${again}`);
      if (r.state === "completed_id_unknown") {
        throw new Error(
          r.sessionUri
            ? `This file's content was already uploaded (${which}); Google confirmed the video but its id has not been read yet. Call youtube_video_upload_continue with this filePath to read it. ${again}`
            : `This file's content was already uploaded (${which}); Google confirmed the video, but its upload session expired before the id was read, so the id can no longer be read here. ${FIND_UNREAD_VIDEO} ` +
                `To create another copy of that video from this content anyway, call again with upload_again: true. ${NOTHING_SENT}`
        );
      }
      if (r.state === "expired" && r.finalBytesSent) {
        throw new Error(
          `An earlier upload of this file's content (${which}) sent its last bytes but its session expired before Google's answer was read, so a video may exist. ` +
            `Check the channel's uploads (youtube_channel_uploads lists them newest first); to upload again anyway, call again with upload_again: true. ${NOTHING_SENT}`
        );
      }
    }
  }

  // The dry-run check for a new upload.
  async checkCanStart(file: VideoFile, uploadAgain: boolean, budget: UploadBudget, signal: AbortSignal): Promise<void> {
    await this.refuseStart(file, uploadAgain, await this.history(file, budget, signal));
  }

  private token(budget: UploadBudget): Promise<string> {
    return tokenWithin(this.deps.getToken, budget, this.deps.secrets);
  }

  start(
    input: VideoUploadInput,
    file: VideoFile,
    publishAt: string | undefined,
    uploadAgain: boolean,
    signal: AbortSignal,
    budget: UploadBudget
  ): Promise<Record<string, unknown>> {
    return this.run(async (hold) => {
      hold(file);
      if (signal.aborted) throw new Error(`The call was canceled before anything was sent. No video was created.`);
      const history = await this.history(file, budget, signal);
      await this.refuseStart(file, uploadAgain, history);
      if (budget.requestTimeout(SESSION_START_TIMEOUT_MS) === undefined) {
        throw new Error(`This call's time ran out before the upload session could be started. ${NOTHING_SENT}`);
      }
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
        owner: await thisOwner(),
        bytesConfirmed: 0,
        offsetKnown: true,
        finalBytesSent: false,
        startedAt: nowIso,
        updatedAt: nowIso,
      };
      // Recorded before the request, so a cut-off call still leaves a trace.
      // The create is exclusive: if another process started this content
      // since the history was read, this call is refused.
      let entry: StoredRecord | undefined;
      try {
        entry = await this.disk(budget, "recording the upload", () => this.deps.store.create(record, (history.at(-1)?.seq ?? 0) + 1));
      } catch (e) {
        if (e instanceof CallLimitError) throw new Error(`${e.message} ${NOTHING_SENT}`);
        throw e;
      }
      if (!entry) {
        await this.refuseStart(file, uploadAgain, await this.history(file, budget, signal));
        throw new Error(`Another server process started an upload of this file's content at the same moment. Call again to see its state. ${NOTHING_SENT}`);
      }

      // Records that guard nothing are cleared out now and then. This runs
      // in the background, so slow storage never holds up the call.
      this.deps.store.prune().catch(() => {});

      const notStarted = async (why: string): Promise<Error> => {
        record.state = "failed";
        record.detail = `session not started: ${why}`;
        try {
          await this.disk(budget, "recording the upload", () => this.deps.store.save(entry));
        } catch {
          // Left as "starting", which also means no video bytes were sent.
        }
        return new Error(`The upload session was not started (${why}). No video bytes were sent and no video was created; calling again is safe.`);
      };

      let token: string;
      try {
        token = await this.token(budget);
      } catch (e) {
        throw await notStarted(e instanceof Error ? e.message : String(e));
      }
      const timeout = budget.requestTimeout(SESSION_START_TIMEOUT_MS);
      if (timeout === undefined) throw await notStarted("this call's time ran out");
      const req = buildSessionStart(input, file, publishAt);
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
        throw await notStarted(e instanceof Error ? e.message : String(e));
      }
      if (res.status !== 200 && res.status !== 201) {
        const err = await apiError(res, "Starting the upload session");
        throw await notStarted(err.message);
      }
      const location = res.headers.get("location");
      if (!location) throw await notStarted("Google's response had no session address");
      try {
        assertGoogleApiUrl(location);
      } catch (e) {
        throw await notStarted(e instanceof Error ? e.message : String(e));
      }
      this.deps.secrets.add(location);
      record.sessionUri = location;
      record.state = "in_progress";
      try {
        await this.disk(budget, "recording the upload session", () => this.deps.store.save(entry));
      } catch (e) {
        throw await notStarted(`the session could not be recorded: ${e instanceof Error ? e.message : String(e)}`);
      }

      return await this.pump(entry, token, signal, budget, true, file);
    });
  }

  // Whether a continue call may send the rest of the file, or only ask
  // Google how far the upload got. Throws the refusal the real call gives.
  // The content's ends and size match the record (that is how it was
  // found); a changed modification time means its middle may differ.
  plan(record: UploadRecord, file: VideoFile): { sendBytes: true } | { sendBytes: false; because: string } {
    if (file.mtimeMs === record.mtimeMs) return { sendBytes: true };
    const why = "The file has changed since this upload began (its modification time differs)";
    // Once the last bytes were sent the video may exist whatever became of
    // the file; only Google's answer is needed.
    if (record.finalBytesSent) return { sendBytes: false, because: why };
    throw new Error(
      `${why}, so its remaining bytes might not match what was sent. Call youtube_video_upload_abandon, then start again. ${NOTHING_SENT}`
    );
  }

  // What a continue call would do now, without doing it.
  dryContinue(filePath: string, budget: UploadBudget, signal: AbortSignal): Promise<Record<string, unknown>> {
    return this.run(async () => {
      const file = await inspectVideoFile(filePath, budget, signal, this.deps.readAt);
      const entry = await this.current(file, budget, signal);
      const { record } = entry;
      const recorded = VideoUploader.settledResult(record) ?? {
        state: record.state,
        videoCreated: record.state === "completed_id_unknown" ? true : record.finalBytesSent ? "unknown" : false,
        bytesConfirmed: record.bytesConfirmed,
        totalBytes: record.sizeBytes,
        confirmedCountIsCurrent: record.offsetKnown,
      };
      const base = { dry_run: true, nothing_sent: true, recorded };
      if (record.state === "starting") await refuseIfHeldElsewhere(entry);
      if (record.state !== "in_progress" && !(record.state === "completed_id_unknown" && record.sessionUri)) {
        return { ...base, would: `send nothing: this upload is ${record.state}` };
      }
      await refuseIfHeldElsewhere(entry);
      const query = { step: "ask Google how many bytes it holds", method: "PUT", headers: { "Content-Range": `bytes */${record.sizeBytes}` } };
      if (record.state === "completed_id_unknown") {
        return { ...base, would: "ask Google for the completed video's id over the upload session, sending no video bytes", would_send: [query] };
      }
      const plan = this.plan(record, file);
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
    });
  }

  // The result for a record whose state needs no request to report.
  static settledResult(record: UploadRecord): Record<string, unknown> | undefined {
    switch (record.state) {
      case "completed":
        return completedResult(record);
      case "completed_id_unknown":
        return record.sessionUri ? undefined : idUnknownResult(record);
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
              note: "The session expired after the last bytes were sent and before Google's answer was read, so a video may exist. Check the channel's uploads (youtube_channel_uploads lists them newest first).",
            }
          : { state: "expired", videoCreated: false, note: "The session expired before the upload completed; no video was created. Start again with youtube_video_upload." };
      default:
        return undefined;
    }
  }

  continueUpload(filePath: string, signal: AbortSignal, budget: UploadBudget): Promise<Record<string, unknown>> {
    return this.run(async (hold) => {
      const file = await inspectVideoFile(filePath, budget, signal, this.deps.readAt);
      hold(file);
      let entry = await this.current(file, budget, signal);
      if (entry.record.state === "starting") await refuseIfHeldElsewhere(entry);
      const settled = VideoUploader.settledResult(entry.record);
      if (settled) return settled;
      entry = await this.own(entry, budget);
      const record = entry.record;
      if (record.state === "completed_id_unknown") {
        const token = await this.token(budget);
        record.offsetKnown = false;
        return await this.pump(entry, token, signal, budget, false, file);
      }
      const plan = this.plan(record, file);
      const token = await this.token(budget);
      if (!plan.sendBytes) record.offsetKnown = false;
      const out = await this.pump(entry, token, signal, budget, plan.sendBytes, file);
      if (!plan.sendBytes && out.state === "in_progress") {
        out.error = `${plan.because}, so the rest of the file was not sent. Call youtube_video_upload_abandon, then start again.`;
      }
      return out;
    });
  }

  abandon(filePath: string, signal: AbortSignal, budget: UploadBudget): Promise<Record<string, unknown>> {
    return this.run(async (hold) => {
      const file = await inspectVideoFile(filePath, budget, signal, this.deps.readAt);
      hold(file);
      let entry = await this.current(file, budget, signal);
      const r = entry.record;
      if (r.state === "completed") {
        throw new Error(`This upload completed as video ${r.video?.videoId}; there is nothing to abandon. ${NOTHING_SENT}`);
      }
      if (r.state === "completed_id_unknown") {
        throw new Error(
          r.sessionUri
            ? `This upload completed (Google confirmed it) but the video's id has not been read yet; there is nothing to abandon. Call youtube_video_upload_continue with this filePath to read the id. ${NOTHING_SENT}`
            : `This upload completed (Google confirmed it), so the video exists and there is nothing to abandon. Its upload session expired before the id was read, so the id can no longer be read here. ${FIND_UNREAD_VIDEO} ${NOTHING_SENT}`
        );
      }
      if (r.state === "starting") await refuseIfHeldElsewhere(entry);
      if (r.state !== "in_progress") {
        return { ...VideoUploader.settledResult(r), note: `Nothing to abandon: this upload is already ${r.state}.` };
      }
      entry = await this.own(entry, budget);
      const record = entry.record;
      // While no request carrying the last byte has gone out, the upload
      // cannot have completed, so it can be dropped without asking Google.
      if (record.finalBytesSent) {
        const token = await this.token(budget);
        record.offsetKnown = false;
        const out = await this.pump(entry, token, signal, budget, false, file);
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
      await this.disk(budget, "recording the abandoned upload", () => this.deps.store.save(entry));
      return {
        state: "abandoned",
        videoCreated: false,
        bytesConfirmed: record.bytesConfirmed,
        totalBytes: record.sizeBytes,
        note: "The upload never completed, so no video was created. Its session is left to expire at Google; this server will not send to it again. A new youtube_video_upload call may start the file again.",
      };
    });
  }

  // Sends the file from the byte Google holds, a chunk at a time, while the
  // budget allows; or, with sendBytes false, only asks Google how far the
  // upload got. The record is saved before each request (marking the offset
  // unknown) and after each answer, so an interruption at any point leaves
  // a record the next call can resolve with a status query.
  private async pump(
    entry: StoredRecord,
    token: string,
    signal: AbortSignal,
    budget: UploadBudget,
    sendBytes: boolean,
    file: VideoFile
  ): Promise<Record<string, unknown>> {
    const record = entry.record;
    const save = () => this.disk(budget, "writing the upload record", () => this.deps.store.save(entry));
    const uri = record.sessionUri;
    if (!uri) throw new Error("This upload has no session recorded. Abandon it and start again.");
    this.deps.secrets.add(uri);
    let failures = 0;
    let lastError: string | undefined;
    let msPerByte: number | undefined;
    const auth = { Authorization: `Bearer ${token}` };

    const stop = (why: string): Record<string, unknown> =>
      record.state === "completed_id_unknown"
        ? { ...idUnknownResult(record), ...(lastError ? { lastError } : {}) }
        : inProgressResult(record, why, lastError);

    // Anything thrown below (reading the file, writing the record) still
    // ends in a result that says whether a video exists and what to do next.
    try {
      for (;;) {
        if (signal.aborted) return stop("the call was canceled");
        if (!sendBytes && record.offsetKnown) return stop("only Google's status was read");

        let res: HttpResponseLike;
        let sentBytes = 0;
        let started = this.deps.clock();
        try {
          // With every byte confirmed there is no chunk left to send; only a
          // status query can tell whether the video was created.
          if (!record.offsetKnown || record.bytesConfirmed >= record.sizeBytes) {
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
            if (budget.chunkTimeout(expected) === undefined) return stop("this call's time ran out");
            const chunk = await withinBudget(
              () => this.deps.readAt(file.realPath, start, end - start),
              budget,
              signal,
              "reading the next chunk of the video file"
            );
            // The chunk was read by path. Checking the file at the path after
            // the read means a different file put there during the call
            // supplies no chunk that is sent: it differs in size or
            // modification time from the upload, or, matching both, is not
            // the file this call looked up.
            const now = await withinBudget(() => stat(file.realPath), budget, signal, "checking the video file is unchanged");
            if (now.size !== record.sizeBytes || now.mtimeMs !== record.mtimeMs || now.dev !== file.dev || now.ino !== file.ino) {
              return {
                ...stop("the file changed during this call"),
                error:
                  "The file at this path changed during this call (it is a different file, or its size or modification time differs from when this upload began), so its remaining bytes might not match what was sent and they were not sent. " +
                  "Call youtube_video_upload_abandon, then start again.",
              };
            }
            const before = { offsetKnown: record.offsetKnown, finalBytesSent: record.finalBytesSent };
            record.offsetKnown = false;
            if (end === record.sizeBytes) record.finalBytesSent = true;
            try {
              await save();
            } catch (e) {
              // The chunk is not sent, so the result reports the upload as
              // it was. The record on disk errs the other way at worst,
              // which the next call resolves with a status query.
              Object.assign(record, before);
              throw e;
            }
            // Checked last, immediately before the chunk is sent, so all the
            // time this call has spent so far is counted. A chunk carrying
            // the last byte is what completes, and so publishes, the video.
            const t = budget.chunkTimeout(expected);
            const blocked = t === undefined ? undefined : publishAtBlocks(record, this.deps.now().getTime(), t);
            if (t === undefined || blocked) {
              Object.assign(record, before);
              await save();
              if (blocked) {
                return {
                  ...stop("the next chunk could still be in flight at publishAt"),
                  error: `${blocked}, so it was not sent. Call youtube_video_upload_abandon, then start again with a later publishAt.`,
                };
              }
              return stop("this call's time ran out");
            }
            sentBytes = end - start;
            started = this.deps.clock();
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
            await save();
            if (e.kind === "canceled") return stop("the call was canceled");
            lastError = e.message;
            failures++;
            if (failures >= MAX_TRANSIENT_FAILURES) return stop(`${failures} requests in a row got no response`);
            if (budget.canWait(RETRY_WAIT_MS)) await this.deps.sleep(RETRY_WAIT_MS);
            continue;
          }
          if (e instanceof CallLimitError) {
            lastError = e.message;
            return stop(e.canceled ? "the call was canceled" : "this call's time ran out");
          }
          throw e;
        }

        if (res.status === 200 || res.status === 201) {
          let body: any;
          let unread: string | undefined;
          try {
            body = await readJson(res);
          } catch (e) {
            unread = `its response could not be read: ${e instanceof Error ? e.message : String(e)}`;
          }
          const id = typeof body?.id === "string" && body.id.length > 0 ? body.id : undefined;
          if (id === undefined) {
            // The status line shows the video was created, but without its
            // id the record must not claim a finished upload. The session is
            // kept: a status query on it repeats the video's details.
            record.state = "completed_id_unknown";
            record.detail = `HTTP ${res.status}; ${unread ?? (body === undefined ? "its response was not JSON" : "its response had no video id")}`;
            record.finalBytesSent = true;
            record.offsetKnown = false;
            record.bytesConfirmed = record.sizeBytes;
            try {
              await save();
            } catch {
              // The record on disk already shows the last bytes sent with the
              // offset unknown, which a continue call resolves the same way.
            }
            return idUnknownResult(record);
          }
          record.state = "completed";
          delete record.sessionUri;
          delete record.detail;
          record.finalBytesSent = false;
          record.offsetKnown = true;
          record.bytesConfirmed = record.sizeBytes;
          record.video = {
            videoId: id,
            privacyStatus: body?.status?.privacyStatus,
            uploadStatus: body?.status?.uploadStatus,
            publishAt: body?.status?.publishAt,
            title: body?.snippet?.title,
          };
          try {
            await save();
          } catch (e) {
            // The record on disk still has the session, so a continue call
            // finds the video with a status query.
            return { ...completedResult(record), recordNotSaved: e instanceof Error ? e.message : String(e) };
          }
          return completedResult(record);
        }

        // A completed upload whose id is unknown only waits for a 200/201;
        // any other answer leaves it as it is.
        if (record.state === "completed_id_unknown") {
          if (res.status === 404 || res.status === 410) {
            delete record.sessionUri;
            await save();
          }
          lastError = `Google answered the status query with HTTP ${res.status}`;
          return stop("Google did not repeat the video's details");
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
          // Google holds less than the whole file, so the upload is not
          // complete and no video exists yet. Holding every byte without
          // confirming the video leaves the outcome to a status query, which
          // the record on disk says so that any later call sends one.
          record.offsetKnown = held < record.sizeBytes;
          if (held < record.sizeBytes) record.finalBytesSent = false;
          await save();
          failures = 0;
          if (held === record.sizeBytes) {
            return stop("Google holds every byte but has not yet confirmed the video");
          }
          continue;
        }

        if (res.status === 404 || res.status === 410) {
          record.state = "expired";
          delete record.sessionUri;
          await save();
          return VideoUploader.settledResult(record)!;
        }

        const err = await apiError(res, sentBytes > 0 ? "Sending video bytes" : "Reading the upload's progress");
        if (TRANSIENT_STATUSES.has(res.status)) {
          record.offsetKnown = false;
          await save();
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
          await save();
          lastError = err.message;
          return stop("Google refused the request; the session is kept for a later call");
        }
        // Once Google may hold the whole file, a refused status query does not
        // say whether the video was created: the record stays in progress,
        // blocking a fresh upload, with the session kept for a later query.
        if (sentBytes === 0 && (record.finalBytesSent || record.bytesConfirmed >= record.sizeBytes)) {
          record.finalBytesSent = true;
          record.offsetKnown = false;
          await save();
          lastError = err.message;
          return stop("Google refused the status query, so whether the video was created is unknown");
        }
        // Any other answer is a definite refusal of this request: the upload
        // did not complete, and the session is not used again.
        record.state = "failed";
        record.detail = err.message;
        delete record.sessionUri;
        record.finalBytesSent = false;
        await save();
        return { ...VideoUploader.settledResult(record)!, error: err.message };
      }
    } catch (e) {
      lastError = e instanceof Error ? e.message : String(e);
      if (e instanceof CallLimitError) return stop(e.canceled ? "the call was canceled" : "this call's time ran out");
      return stop("an unexpected error stopped the call");
    }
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

// A completed upload whose video id was not in Google's answer.
function idUnknownResult(record: UploadRecord): Record<string, unknown> {
  return {
    state: "completed_id_unknown",
    videoCreated: true,
    uploadedBytes: record.sizeBytes,
    error: `Google confirmed the upload, but the video's id could not be read from its answer (${record.detail ?? "no details"}). The video exists; its id is not known yet.`,
    next: record.sessionUri
      ? "Call youtube_video_upload_continue with the same filePath: it asks Google for the video over the same upload session and reports its id. Do not upload the file again."
      : `The upload session has expired, so the id can no longer be read from it. ${FIND_UNREAD_VIDEO} Do not upload the file again.`,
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
    videoId: v?.videoId,
    title: v?.title,
    privacyStatus: v?.privacyStatus,
    uploadStatus: v?.uploadStatus,
    publishAt: v?.publishAt,
    requested: { privacyStatus: record.requested.privacyStatus, publishAt: record.requested.publishAt },
    uploadedBytes: record.sizeBytes,
    ...(mismatches.length ? { storedDiffersFromRequested: mismatches } : {}),
  };
}
