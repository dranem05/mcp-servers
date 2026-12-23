// Reels: input checks for the video, the time budget of a Reel call, and
// the records of Reel containers this server created.
import { randomBytes } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { extname, isAbsolute, join } from "node:path";
import { assertSlug, writeJsonAtomic } from "./credentials.js";
import { InstagramApiError } from "./graph.js";
import { MIN_REQUEST_MS, NOTHING_SENT, PUBLISH_BUDGET_MS } from "./publish.js";

// Meta's documented Reel limits: at most 300 MB (counted here in decimal
// megabytes, the stricter reading), MP4 or MOV, 3 s to 15 min long.
export const REEL_MAX_BYTES = 300 * 1000 * 1000;
export const REEL_VIDEO_EXTENSIONS = [".mp4", ".mov"];
export const THUMB_OFFSET_MAX_MS = 15 * 60 * 1000;
// Instagram's limit on a comment's length is not documented for the API;
// the caption limit is used, the same as the app's.
export const COMMENT_MAX = 2200;
// Meta expires an unpublished container after 24 hours. Records are kept a
// while longer, so the status tool can still explain an old container id.
export const RECORD_RETAIN_DAYS = 7;
// Time an upload leaves at the end of its call, for one status read and
// the result.
export const UPLOAD_TAIL_MS = 3_000;
// The longest an upload request can get in one call.
export const UPLOAD_MAX_MS = PUBLISH_BUDGET_MS - UPLOAD_TAIL_MS;

// Meta's error replies to media_publish that mean the request published
// nothing, so the container may be published again. A code qualifies only
// when Meta's content-publishing error documentation
// (developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/error-codes)
// gives it, with this HTTP status and subcode, a meaning under which no
// media was created: the container was not ready, or the account's daily
// publishing limit stopped the request. Codes whose documented fix is to
// retry (server errors, timeouts, temporary errors), codes that are not
// specific to publishing, and any code whose effect is not certain stay
// off the list: their outcome is unknown.
export const PUBLISH_DEFINITE_REFUSALS: ReadonlyArray<{ status: number; code: number; subcode: number; meaning: string }> = [
  { status: 400, code: 9007, subcode: 2207027, meaning: "the media is not ready to be published" },
  { status: 400, code: 9, subcode: 2207042, meaning: "the account reached its daily publishing limit" },
];

// True only when `e` is Meta's reply matching PUBLISH_DEFINITE_REFUSALS.
export function definitelyRefused(e: unknown): e is InstagramApiError {
  return (
    e instanceof InstagramApiError &&
    PUBLISH_DEFINITE_REFUSALS.some((r) => r.status === e.status && r.code === e.code && r.subcode === e.subcode)
  );
}

export interface VideoFile {
  path: string;
  size: number;
  mtimeMs: number;
}

// Checks a local video before anything is sent: an absolute path to an
// existing, non-empty regular .mp4 or .mov file within Meta's size limit.
// The size and modification time identify the file, so an upload continued
// later can refuse a file that changed in between.
export function validateVideoPath(path: string): VideoFile {
  if (path.includes("\0")) throw new Error(`video_path contains a NUL character. ${NOTHING_SENT}`);
  if (!isAbsolute(path)) {
    throw new Error(`video_path must be an absolute path (the server's working directory is not the caller's). ${NOTHING_SENT}`);
  }
  const ext = extname(path).toLowerCase();
  if (!REEL_VIDEO_EXTENSIONS.includes(ext)) {
    throw new Error(`video_path must be an MP4 or MOV file (${REEL_VIDEO_EXTENSIONS.join(", ")}); got ${JSON.stringify(ext || "no extension")}. ${NOTHING_SENT}`);
  }
  let st;
  try {
    st = statSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    throw new Error(`video_path could not be read (${code === "ENOENT" ? "no such file" : code ?? "unknown error"}). ${NOTHING_SENT}`);
  }
  if (!st.isFile()) throw new Error(`video_path is not a regular file. ${NOTHING_SENT}`);
  if (st.size === 0) throw new Error(`video_path is an empty file. ${NOTHING_SENT}`);
  if (st.size > REEL_MAX_BYTES) {
    throw new Error(`video_path is ${st.size} bytes; Meta's limit for a Reel is 300 MB (${REEL_MAX_BYTES} bytes). ${NOTHING_SENT}`);
  }
  return { path, size: st.size, mtimeMs: st.mtimeMs };
}

export interface VideoBytes {
  bytes: Buffer<ArrayBuffer>;
  size: number;
  mtimeMs: number;
}

// Reads a whole video file without blocking the event loop; `signal`
// aborts the read. The size and modification time come from the same open
// file as the bytes.
export async function readVideo(path: string, signal: AbortSignal): Promise<VideoBytes> {
  const fh = await open(path, "r");
  try {
    const st = await fh.stat();
    const bytes = (await fh.readFile({ signal })) as Buffer<ArrayBuffer>;
    return { bytes, size: st.size, mtimeMs: st.mtimeMs };
  } finally {
    await fh.close();
  }
}

// The upload speed a file needs to be sent in `ms`, in Mbit/s, rounded up
// to one decimal.
export function neededMbitPerS(size: number, ms: number): number {
  return Math.ceil((size * 8) / (ms / 1000) / 1e5) / 10;
}

// Tracks one Reel call's time on a monotonic clock (milliseconds): the
// call finishes within PUBLISH_BUDGET_MS of starting, like the publish
// tools, so its result arrives before a client's 60 s timeout.
export class CallBudget {
  private readonly end: number;

  constructor(private readonly clock: () => number) {
    this.end = clock() + PUBLISH_BUDGET_MS;
  }

  // The timeout for a request: `capMs`, cut to the time left less `keepMs`.
  // Undefined when that is under MIN_REQUEST_MS, meaning the request must
  // not be started. A whole millisecond, as AbortSignal.timeout requires.
  requestTimeout(capMs: number, keepMs = 0): number | undefined {
    const left = Math.floor(Math.min(capMs, this.end - this.clock() - keepMs));
    return left >= MIN_REQUEST_MS ? left : undefined;
  }
}


// Thrown when a read of the video file outlasts the time it was given.
export class ReadTimedOutError extends Error {
  constructor(ms: number) {
    super(`the video file was not read within ${ms / 1000} s`);
    this.name = "ReadTimedOutError";
  }
}

// Runs `read` with at most `ms` milliseconds and `signal` as its cancel.
// Settles as soon as either fires, even if the read itself ignores its
// signal (a file a cloud drive must first download can stall inside the
// file system), so the call's result is never held up by the read.
export function readWithin(
  read: (path: string, signal: AbortSignal) => Promise<VideoBytes>,
  path: string,
  signal: AbortSignal,
  ms: number
): Promise<VideoBytes> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new ReadTimedOutError(ms)), ms);
  const onCancel = () => ac.abort(signal.reason);
  signal.addEventListener("abort", onCancel, { once: true });
  if (signal.aborted) onCancel();
  return new Promise<VideoBytes>((resolve, reject) => {
    if (ac.signal.aborted) return reject(ac.signal.reason);
    ac.signal.addEventListener("abort", () => reject(ac.signal.reason), { once: true });
    read(path, ac.signal).then(resolve, reject);
  }).finally(() => {
    clearTimeout(timer);
    signal.removeEventListener("abort", onCancel);
  });
}

export type UploadState = "not started" | "incomplete" | "complete";

// How far before the container's recorded creation a Reel's timestamp may
// be and still count, for clocks that differ between this machine and Meta.
export const CLOCK_SLACK_MS = 5 * 60_000;

export interface MediaItem {
  id?: unknown;
  caption?: unknown;
  timestamp?: unknown;
  permalink?: unknown;
  media_product_type?: unknown;
}

export interface ReelMatch {
  media_id: string;
  permalink?: string;
  timestamp: string;
}

// Captions as Meta may hand them back: line endings unified and outer
// whitespace dropped. Nothing else is changed.
export function normalizeCaption(text: string): string {
  return text.replace(/\r\n?/g, "\n").trim();
}

// The account's Reels, among `media`, that could be the container's: a
// REELS item published no earlier than CLOCK_SLACK_MS before the container
// was created, whose caption equals the container's (both normalized; an
// empty caption matches only a Reel without one). Those published
// after the container was created come first, oldest first; those inside
// the slack before it follow. Meta's timestamps look like
// 2026-12-15T17:01:24+0000.
export function matchPublishedReel(media: MediaItem[], caption: string, createdAt: string): ReelMatch[] {
  const created = Date.parse(createdAt);
  const from = created - CLOCK_SLACK_MS;
  if (Number.isNaN(from)) return [];
  const want = normalizeCaption(caption);
  const out: ReelMatch[] = [];
  for (const m of media) {
    if (typeof m?.id !== "string" || m.media_product_type !== "REELS" || typeof m.timestamp !== "string") continue;
    const at = parseMetaTime(m.timestamp);
    if (at === undefined || at < from) continue;
    const got = normalizeCaption(typeof m.caption === "string" ? m.caption : "");
    if (got !== want) continue;
    out.push({ media_id: m.id, ...(typeof m.permalink === "string" ? { permalink: m.permalink } : {}), timestamp: m.timestamp });
  }
  const key = (m: ReelMatch) => {
    const at = parseMetaTime(m.timestamp)!;
    return [at < created ? 1 : 0, at];
  };
  return out.sort((a, b) => {
    const [ka, kb] = [key(a), key(b)];
    return ka[0] - kb[0] || ka[1] - kb[1];
  });
}

// What to do after a publish whose result was lost. Never invites a repost
// on "not seen yet" alone: Meta's listing can lag behind a publish.
export const UNKNOWN_NEXT =
  "Call instagram_reel_status with this container_id: it shows Meta's status and any Reel with this caption in the account's recent media, which can lag behind a publish. " +
  "If Meta's status is not PUBLISHED and no Reel with this caption shows after about 10 minutes, check the account in the Instagram app before creating a new Reel. Never republish this container.";

// The recent-media search for a container's caption: the Reels found, or
// why the search did not run.
export type LiveCheck = { checked: true; matches: ReelMatch[]; more: boolean } | { checked: false; reason: string };

// Meta's container status as read in this call, or why it could not be.
export type StatusRead = { read: true; code?: string } | { read: false; reason: string };

// What this server's other records with the same caption, on the same
// account, say: published from their own publish reply, a publish whose
// outcome is unknown, or record files that cannot be read (which could be
// either).
export interface Siblings {
  published: ReadonlyArray<{ container_id: string; media_id?: string }>;
  unknown: ReadonlyArray<{ container_id: string; sent_at: string }>;
  unreadable: ReadonlyArray<string>;
}

export const NO_SIBLINGS: Siblings = { published: [], unknown: [], unreadable: [] };

// The advice a status call gives, from what this call read, the
// container's publish state and the other records with its caption only,
// so the same facts give the same words on every call. When anything
// suggests that a Reel with this caption may already be out, the advice is
// one verdict about the caption, and the status's own advice (such as
// "create a new Reel") is left out. In order:
//   1. A Reel with the caption is live in recent media.
//   2. This container was published, from its own publish reply.
//   3. This container's publish outcome is unknown and Meta reports it
//      PUBLISHED.
//   4. Another container with the caption was published, from its own
//      publish reply.
//   5. A Reel with the caption may be out: this container's or another's
//      publish outcome is unknown, or a record cannot be read.
//   6. Otherwise, `lifecycle`: what the status means (processing, ready,
//      failed, expired).
// "Publish this container" is named only when Meta reports it FINISHED and
// no publish request was sent for it.
export function reelAdvice(p: PublishState, status: StatusRead, live: LiveCheck | undefined, lifecycle: string, siblings: Siblings = NO_SIBLINGS): string {
  if (live?.checked && live.matches.length > 0) {
    const [first, ...rest] = live.matches;
    const link = (m: ReelMatch) => m.permalink ?? `media ${m.media_id}`;
    return (
      `A Reel with this caption is live: ${link(first)} (published ${first.timestamp})` +
      (rest.length ? `, and ${rest.length} more with the same caption: ${rest.map(link).join(", ")}` : "") +
      ". Do not post it again."
    );
  }
  if (p.published) {
    return `Published${p.published.media_id ? ` as media ${p.published.media_id}` : ""}. It cannot be published again. Do not post this caption again.`;
  }
  const ownUnknown = publishBlocked(p);
  if (ownUnknown && status.read && status.code === "PUBLISHED") {
    return "Meta reports this container PUBLISHED, so the Reel is live. Do not post it again.";
  }
  const publishable = !ownUnknown && status.read && status.code === "FINISHED";
  const dont = publishable ? "Do not publish this container or create a new Reel with this caption" : "Do not create a new Reel with this caption";
  if (siblings.published.length > 0) {
    const e = siblings.published[0];
    return (
      `A Reel with this caption was already published by container ${e.container_id}${e.media_id ? ` as media ${e.media_id}` : ""}, even if it does not show in recent media yet. ` +
      `${dont}.${ownUnknown ? " Never republish this container." : ""}`
    );
  }
  const why: string[] = [];
  if (ownUnknown) why.push(`a publish request for this container was sent at ${p.attempt!.sent_at} and its outcome is unknown`);
  if (siblings.unknown.length > 0) {
    const e = siblings.unknown[0];
    why.push(`a publish request for container ${e.container_id}, with the same caption, was sent at ${e.sent_at} and its outcome is unknown`);
  }
  if (siblings.unreadable.length > 0) {
    why.push(`the Reel record ${siblings.unreadable.join(", ")} could not be read, so a container with this caption whose outcome is unknown cannot be ruled out`);
  }
  if (why.length > 0) {
    const seen = [
      !status.read ? `Meta's status for this container could not be read (${status.reason})` : `Meta reports status ${status.code ?? "none"} for this container`,
      !live
        ? undefined
        : live.checked
          ? `no Reel with this caption shows in the account's recent media yet${live.more ? " (only the newest posts were checked)" : ""}`
          : `recent media could not be checked (${live.reason})`,
    ].filter((x): x is string => x !== undefined);
    return (
      `A Reel with this caption may already be out: ${why.join("; ")}. ${seen.join("; ")}. Meta's listing can lag behind a publish. ` +
      `${dont} yet: call instagram_reel_status again, and if Meta's status is not PUBLISHED and no Reel with this caption shows after about 10 minutes, check the account in the Instagram app before posting it.` +
      (ownUnknown ? " Never republish this container." : "")
    );
  }
  if (!status.read) return `Meta's status could not be read (${status.reason}). Call instagram_reel_status again.`;
  return lifecycle;
}

// Meta's ISO 8601 time with a +0000-style offset, in ms; undefined when it
// is not one.
export function parseMetaTime(text: string): number | undefined {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})([+-]\d{2}):?(\d{2})$/.exec(text);
  if (!m) return undefined;
  const ms = Date.parse(`${m[1]}${m[2]}:${m[3]}`);
  return Number.isNaN(ms) ? undefined : ms;
}

// What this server knows about one container when it was created, plus
// the progress of its upload. Written once at create, then changed only by
// the calls that upload to it.
export interface ReelRecord {
  container_id: string;
  // The professional account the container was created on.
  account_id: string;
  created_at: string;
  source: "file" | "url";
  // For a local file: where it was read from and what identified it.
  video_path?: string;
  file_size?: number;
  file_mtime_ms?: number;
  // "complete" is never stored here: it is the container's uploaded marker.
  upload?: Exclude<UploadState, "complete">;
  // How many upload requests for this container got no reply in time.
  upload_timeouts?: number;
  // The caption sent with the container ("" for none), to find the Reel
  // among recent media when a publish result was lost. Absent in a record
  // that did not store it, which makes that search impossible.
  caption?: string;
}

// Why a publish attempt is known to have published nothing: Meta refused
// it with one of PUBLISH_DEFINITE_REFUSALS. Nothing else closes an attempt.
export interface Closure {
  reason: "refused";
  at: string;
  error_code?: number;
  error_subcode?: number;
}

export interface PublishState {
  // The newest publish attempt for the container, if any.
  attempt?: { n: number; sent_at: string; closed?: Closure };
  published?: { at: string; media_id?: string };
}

// A record as read, with the facts kept in its marker files.
export interface ReelView extends Omit<ReelRecord, "upload"> {
  upload?: UploadState;
  publish: PublishState;
}

// True when a publish request may have published the container, so no
// other may be sent: it was published, or its newest attempt is not known
// to have published nothing.
export function publishBlocked(p: PublishState): boolean {
  return p.published !== undefined || (p.attempt !== undefined && p.attempt.closed === undefined);
}

// The publish state as shown in a tool result.
export function publishSummary(p: PublishState): Record<string, unknown> | undefined {
  if (p.published) return { outcome: "published", ...(p.published.media_id ? { media_id: p.published.media_id } : {}), at: p.published.at };
  if (!p.attempt) return undefined;
  const c = p.attempt.closed;
  return {
    sent_at: p.attempt.sent_at,
    outcome: c ? c.reason : "unknown",
    ...(c?.error_code !== undefined ? { error_code: c.error_code } : {}),
    ...(c?.error_subcode !== undefined ? { error_subcode: c.error_subcode } : {}),
  };
}

// A container id goes into file names, so only a plain numeric id is
// accepted: it cannot name a path outside the record directory.
export function assertContainerId(id: string): void {
  if (typeof id !== "string" || !/^[0-9]{1,30}$/.test(id)) {
    throw new Error(`${JSON.stringify(String(id)).slice(0, 40)} is not a numeric container id.`);
  }
}

export function reelRecordDir(tokenDir: string, slug: string): string {
  assertSlug(slug);
  return join(tokenDir, `instagram-${slug}-reels`);
}

function isRecord(r: any, id: string): r is ReelRecord {
  return (
    r !== null &&
    typeof r === "object" &&
    r.container_id === id &&
    (r.caption === undefined || typeof r.caption === "string") &&
    typeof r.account_id === "string" &&
    typeof r.created_at === "string" &&
    (r.source === "file" || r.source === "url")
  );
}

// The Reel containers this server created: one directory (mode 0700) next
// to the credentials, holding for each container `<id>.json` (its record)
// and marker files that are only ever created, exclusively, never changed:
//   <id>.uploaded            Meta confirmed the whole upload.
//   <id>.publish-<n>         publish attempt n was sent (n counts from 1).
//   <id>.publish-<n>.closed  attempt n is known to have published nothing.
//   <id>.published           the container was published.
// Each container's files are its own, so processes working on different
// containers never touch the same file. A new publish attempt is the
// exclusive create of the next attempt's marker, so across any number of
// processes at most one request is ever sent per attempt, and an attempt is
// made only after the one before it is closed. A record or marker is
// written whole to `<name>.tmp-<random>` first and then hard-linked into
// place, so it never exists with partial contents. Files are mode 0600;
// everything of a container is removed RECORD_RETAIN_DAYS after it was
// created (after its record file was last written, when the record cannot
// be read).
export class ReelRecords {
  constructor(
    readonly dir: string,
    private readonly now: () => Date
  ) {}

  // Creates the directory if needed; throws if it is unusable.
  ready(): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      if (!statSync(this.dir).isDirectory()) throw new Error("not a directory");
    } catch (e) {
      throw new Error(`The Reel record directory ${this.dir} is not usable (${(e as NodeJS.ErrnoException)?.code ?? messageOf(e)}).`);
    }
  }

  private file(id: string, suffix: string): string {
    assertContainerId(id);
    return join(this.dir, `${id}${suffix}`);
  }

  // Records a newly created container; refuses one already recorded.
  add(record: ReelRecord): void {
    this.ready();
    if (!this.create(this.file(record.container_id, ".json"), record)) {
      throw new Error(`Container ${record.container_id} is already recorded.`);
    }
  }

  // The container's record and markers, or undefined when it has no record
  // (or its record has expired, which removes its files).
  get(id: string): ReelView | undefined {
    const oldest = this.now().getTime() - RECORD_RETAIN_DAYS * 86_400_000;
    let rec: ReelRecord | undefined;
    try {
      rec = this.readRecord(id);
    } catch (e) {
      // A damaged record still expires, by the time it was last written.
      if ((this.mtimeOf(this.file(id, ".json")) ?? Infinity) < oldest) {
        this.forget(id);
        return undefined;
      }
      throw e;
    }
    if (!rec) return undefined;
    if (Date.parse(rec.created_at) < oldest) {
      this.forget(id);
      return undefined;
    }
    return {
      ...rec,
      ...(rec.source === "file" ? { upload: existsSync(this.file(id, ".uploaded")) ? "complete" : rec.upload ?? "not started" } : {}),
      publish: this.publishState(id),
    };
  }

  // Every recorded container, oldest first, and the names of record files
  // that could not be read.
  all(): { reels: ReelView[]; unreadable: string[] } {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return { reels: [], unreadable: [] };
      throw e;
    }
    const reels: ReelView[] = [];
    const unreadable: string[] = [];
    for (const name of names) {
      const m = /^([0-9]{1,30})\.json$/.exec(name);
      if (!m) continue;
      try {
        const v = this.get(m[1]);
        if (v) reels.push(v);
      } catch {
        unreadable.push(name);
      }
    }
    reels.sort((a, b) => a.created_at.localeCompare(b.created_at));
    return { reels, unreadable };
  }

  // Changes the upload fields of a container's record: `change` gets the
  // record as it is on disk, and the result replaces it through a temp
  // file renamed over it, so a reader never sees half a record.
  update(id: string, change: (current: ReelRecord) => Pick<ReelRecord, "upload" | "upload_timeouts">): ReelRecord {
    const current = this.readRecord(id);
    if (!current) throw new Error(`Container ${id} has no record.`);
    const next = { ...current, ...change(current) };
    writeJsonAtomic(this.file(id, ".json"), next);
    return next;
  }

  markUploaded(id: string): void {
    this.create(this.file(id, ".uploaded"), { at: this.now().toISOString() });
  }

  // False when the container was already marked published (the marker is
  // never changed, so an earlier one without a media id keeps lacking it).
  markPublished(id: string, mediaId?: string): boolean {
    return this.create(this.file(id, ".published"), { at: this.now().toISOString(), ...(mediaId ? { media_id: mediaId } : {}) });
  }

  // Claims the next publish attempt, before media_publish is sent. Returns
  // its number, or throws BlockedError (sending nothing) when the container
  // was published or an earlier attempt is not closed, including one that
  // another process claimed a moment ago.
  beginPublish(id: string, sentAt: string): number {
    for (;;) {
      const p = this.publishState(id);
      if (publishBlocked(p)) throw new BlockedError(p);
      const n = (p.attempt?.n ?? 0) + 1;
      if (this.create(this.file(id, `.publish-${n}`), { sent_at: sentAt })) return n;
    }
  }

  // Records that attempt `n` published nothing; a later attempt may follow.
  closeAttempt(id: string, n: number, closure: Closure): void {
    this.create(this.file(id, `.publish-${n}.closed`), closure);
  }

  publishState(id: string): PublishState {
    const out: PublishState = {};
    const published = this.readJson(this.file(id, ".published"));
    if (published) out.published = { at: String(published.at ?? "unknown"), ...(typeof published.media_id === "string" ? { media_id: published.media_id } : {}) };
    // Attempts are claimed in order, so the newest is the last that exists.
    let n = 0;
    while (existsSync(this.file(id, `.publish-${n + 1}`))) n++;
    if (n > 0) {
      const sent = this.readJson(this.file(id, `.publish-${n}`));
      const closed = this.readJson(this.file(id, `.publish-${n}.closed`));
      // A marker whose time cannot be read is shown as sent when its file
      // was written.
      const path = this.file(id, `.publish-${n}`);
      const sentAt = typeof sent?.sent_at === "string" && !Number.isNaN(Date.parse(sent.sent_at)) ? sent.sent_at : this.mtimeIso(path);
      // Only a closure recording Meta's refusal closes the attempt; a
      // damaged or different one leaves it open, so the container stays
      // blocked.
      out.attempt = { n, sent_at: sentAt, ...(closed?.reason === "refused" ? { closed: closed as Closure } : {}) };
    }
    return out;
  }

  private readRecord(id: string): ReelRecord | undefined {
    const path = this.file(id, ".json");
    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw this.unreadable(path, (e as NodeJS.ErrnoException)?.code ?? String(e));
    }
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw this.unreadable(path, "not valid JSON");
    }
    if (!isRecord(parsed, id)) throw this.unreadable(path, "unexpected contents");
    return parsed;
  }

  // A marker's contents, or undefined when it does not exist. A damaged
  // marker reads as empty, which still counts as existing.
  private readJson(path: string): any {
    let raw: string;
    try {
      raw = readFileSync(path, "utf-8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return undefined;
      throw e;
    }
    try {
      return JSON.parse(raw);
    } catch {
      return {};
    }
  }

  // Creates `path` exclusively with `data`. False when it already exists.
  // The contents are written and synced to a temp file first; the link
  // fails if `path` exists, which keeps the create exclusive across
  // processes. On any failure no file is left at `path` or at the temp.
  private create(path: string, data: unknown): boolean {
    const tmp = `${path}.tmp-${randomBytes(6).toString("hex")}`;
    try {
      const fd = openSync(tmp, "wx", 0o600);
      try {
        const buf = Buffer.from(JSON.stringify(data) + "\n");
        for (let off = 0; off < buf.length; ) off += writeSync(fd, buf, off);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      try {
        linkSync(tmp, path);
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === "EEXIST") return false;
        throw e;
      }
      return true;
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  // A file's modification time in ms, or undefined when it cannot be read.
  private mtimeOf(path: string): number | undefined {
    try {
      return statSync(path).mtimeMs;
    } catch {
      return undefined;
    }
  }

  private mtimeIso(path: string): string {
    const ms = this.mtimeOf(path);
    return ms === undefined ? "unknown" : new Date(ms).toISOString();
  }

  // Removes every file of an expired container, temp files left by a
  // crash included.
  private forget(id: string): void {
    assertContainerId(id);
    for (const name of readdirSync(this.dir)) {
      if (name.startsWith(`${id}.`)) rmSync(join(this.dir, name), { force: true });
    }
  }

  private unreadable(path: string, why: string): Error {
    return new Error(`Could not read the Reel record ${path} (${why}). Fix or remove it; until then this container cannot be continued or published.`);
  }
}

// A publish refused before sending, because one may already have gone out.
export class BlockedError extends Error {
  constructor(readonly state: PublishState) {
    super("A publish request for this container may already have published it.");
    this.name = "BlockedError";
  }
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
