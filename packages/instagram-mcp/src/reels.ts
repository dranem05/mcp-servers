// Reels: input checks for the video, the time budget of a Reel call, and
// the record file of Reel containers this server created.
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { open } from "node:fs/promises";
import { dirname, extname, isAbsolute, join } from "node:path";
import { assertSlug, writeJsonAtomic } from "./credentials.js";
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
// The record file's lock: how long a call waits for another process to
// release it, and the age past which a lock is taken to be left behind by a
// process that died holding it (a holder keeps it for milliseconds).
export const RECORD_LOCK_WAIT_MS = 2_000;
export const RECORD_LOCK_STALE_MS = 10_000;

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

export type UploadState = "not started" | "incomplete" | "complete";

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
  upload?: UploadState;
  // How many upload requests for this container got no reply in time.
  upload_timeouts?: number;
  // Set before media_publish is sent, so a retry can never send a second
  // one for this container. "rejected" means Meta replied with an error, so
  // nothing was published and the container may be published again.
  publish?: {
    sent_at: string;
    outcome: "unknown" | "published" | "rejected";
    media_id?: string;
    error_code?: number;
    error_subcode?: number;
  };
}

// The fields a change to an existing record may set.
export type ReelChange = Partial<Pick<ReelRecord, "upload" | "upload_timeouts" | "publish">>;

export function reelRecordsPath(tokenDir: string, slug: string): string {
  assertSlug(slug);
  return join(tokenDir, `instagram-${slug}-reels.json`);
}

function isRecord(r: any): r is ReelRecord {
  return (
    r !== null &&
    typeof r === "object" &&
    typeof r.container_id === "string" &&
    typeof r.account_id === "string" &&
    typeof r.created_at === "string" &&
    (r.source === "file" || r.source === "url")
  );
}

// The Reel containers this server created, in a JSON file next to the
// credentials (mode 0600). It is what lets publishing refuse a container
// that is not this account's or that was already sent for publishing, and
// lets the status tool list containers whose create call's result never
// reached the client. Read on every use; written atomically. Several server
// processes may share the file, so every read-modify-write holds a lock
// file and merges its change into the records as they are at that moment.
export class ReelRecords {
  constructor(
    readonly path: string,
    private readonly now: () => Date
  ) {}

  all(): ReelRecord[] {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf-8");
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return [];
      throw this.unreadable((e as NodeJS.ErrnoException)?.code ?? String(e));
    }
    let parsed: any;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw this.unreadable("not valid JSON");
    }
    if (!Array.isArray(parsed?.reels) || !parsed.reels.every(isRecord)) throw this.unreadable("unexpected contents");
    return parsed.reels;
  }

  get(containerId: string): ReelRecord | undefined {
    return this.all().find((r) => r.container_id === containerId);
  }

  // Records a newly created container.
  async add(record: ReelRecord, waitMs = RECORD_LOCK_WAIT_MS): Promise<void> {
    await this.locked(waitMs, () => {
      const all = this.all();
      if (all.some((r) => r.container_id === record.container_id)) throw new Error(`Container ${record.container_id} is already recorded.`);
      this.write(all, record);
    });
  }

  // The one way a record changes: `change` gets the record as it is on
  // disk under the lock, and the fields it returns are merged into it, so a
  // field another call or process wrote is never dropped. `change` may
  // throw to refuse, which writes nothing; check-and-set steps such as
  // marking a publish as sent are therefore atomic across processes.
  async update(containerId: string, change: (current: ReelRecord) => ReelChange, waitMs = RECORD_LOCK_WAIT_MS): Promise<ReelRecord> {
    return this.locked(waitMs, () => {
      const all = this.all();
      const current = all.find((r) => r.container_id === containerId);
      if (!current) throw new Error(`Container ${containerId} has no record.`);
      const next = { ...current, ...change(current) };
      this.write(all, next);
      return next;
    });
  }

  // Writes `all` with `record` in place of its container's entry, dropping
  // records older than RECORD_RETAIN_DAYS.
  private write(all: ReelRecord[], record: ReelRecord): void {
    const cutoff = this.now().getTime() - RECORD_RETAIN_DAYS * 86_400_000;
    const kept = all.filter((r) => r.container_id !== record.container_id && !(Date.parse(r.created_at) < cutoff));
    writeJsonAtomic(this.path, { reels: [...kept, record] });
  }

  // Runs `fn` holding `<file>.lock`, created exclusively (O_EXCL). Waits up
  // to `waitMs` for another holder; a lock older than RECORD_LOCK_STALE_MS
  // is removed as left behind by a dead process. `fn` is synchronous, so
  // the lock is held only while the file is read and written.
  private async locked<T>(waitMs: number, fn: () => T): Promise<T> {
    const lock = `${this.path}.lock`;
    const id = `${process.pid}-${randomBytes(8).toString("hex")}`;
    const deadline = Date.now() + Math.max(0, waitMs);
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    for (;;) {
      let fd: number;
      try {
        fd = openSync(lock, "wx", 0o600);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code;
        if (code !== "EEXIST") throw new Error(`Could not lock the Reel record file ${this.path} (${code ?? String(e)}).`);
        if (this.removeIfStale(lock)) continue;
        if (Date.now() >= deadline) {
          throw new Error(`The Reel record file ${this.path} is locked by another process (${lock}) and was not released in time.`);
        }
        await new Promise((r) => setTimeout(r, 15));
        continue;
      }
      try {
        writeSync(fd, id);
      } finally {
        closeSync(fd);
      }
      try {
        return fn();
      } finally {
        this.release(lock, id);
      }
    }
  }

  private release(lock: string, id: string): void {
    try {
      if (readFileSync(lock, "utf-8") === id) rmSync(lock, { force: true });
    } catch {
      // Already gone: a waiter judged it stale.
    }
  }

  // Removes a lock older than RECORD_LOCK_STALE_MS, if it is still the same
  // lock when removed. True when the caller should try again at once.
  private removeIfStale(lock: string): boolean {
    try {
      const before = readFileSync(lock, "utf-8");
      if (Date.now() - statSync(lock).mtimeMs <= RECORD_LOCK_STALE_MS) return false;
      if (readFileSync(lock, "utf-8") !== before) return true;
      rmSync(lock, { force: true });
      return true;
    } catch (e) {
      // Released between the failed create and this check.
      if ((e as NodeJS.ErrnoException)?.code === "ENOENT") return true;
      throw e;
    }
  }

  private unreadable(why: string): Error {
    return new Error(
      `Could not read the Reel record file ${this.path} (${why}). Fix or remove it; until then Reels cannot be created, continued or published.`
    );
  }
}
