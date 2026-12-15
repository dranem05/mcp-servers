import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

// The record of every video upload this server has started, kept on disk so
// that whether a video exists can still be answered after the call that
// started it was cut off, the client gave up, or the server restarted.
//
// The file holds each in-progress upload's resumable session URI. Anyone
// holding that URI can send bytes into the upload, so it is a secret: it is
// never put in a tool result, an error or a log, and the file is written
// with mode 0600 in a directory created with mode 0700. By default the file
// sits beside the credentials file, whose refresh token is a strictly
// larger power over the same channel, so keeping the URI there gives it to
// no one who could not already upload. The URI is deleted from the record
// as soon as the upload completes, fails, or is abandoned.
//
// Several server processes may share the file (one per client session).
// Every read-modify-write holds an exclusive lock file beside it, and a call
// that is running an upload marks the record as claimed, so a second process
// never sends into the same session at the same time.

export type UploadState =
  // The session-start request was about to be sent or got no clear answer;
  // no video bytes were sent.
  | "starting"
  | "in_progress"
  | "completed"
  // Google no longer knows the session (404/410).
  | "expired"
  // Google refused the upload outright; it did not complete.
  | "failed"
  | "abandoned";

export interface RequestedVideo {
  title: string;
  privacyStatus: string;
  publishAt?: string;
  categoryId?: string;
  selfDeclaredMadeForKids: boolean;
  notifySubscribers?: boolean;
}

export interface StoredVideo {
  videoId: string;
  privacyStatus?: string;
  uploadStatus?: string;
  publishAt?: string;
  title?: string;
}

export interface UploadRecord {
  // Random local id, for telling records apart; not a Google id.
  uploadId: string;
  // The real path (symlinks resolved) of the file the upload began from.
  filePath: string;
  // Size plus a hash of the file's first and last bytes, so a moved or
  // copied file is still matched to its upload.
  fingerprint: string;
  sizeBytes: number;
  mtimeMs: number;
  mimeType: string;
  chunkBytes: number;
  requested: RequestedVideo;
  state: UploadState;
  sessionUri?: string;
  // Bytes Google last confirmed it holds.
  bytesConfirmed: number;
  // False once a request that could move the confirmed count has been sent
  // and not yet answered; the next step is then a status query.
  offsetKnown: boolean;
  // True when a request carrying the file's last byte was sent and nothing
  // since has shown the upload incomplete: the video may exist.
  finalBytesSent: boolean;
  video?: StoredVideo;
  // Why a failed or expired upload ended.
  detail?: string;
  // Set while a call is running this upload; see CLAIM_STALE_MS.
  claim?: { owner: string; at: string };
  startedAt: string;
  updatedAt: string;
}

// The lock is held only for one read-modify-write (milliseconds), so a lock
// older than LOCK_STALE_MS was left by a process that died holding it.
// Waiting at most LOCK_WAIT_MS, which is longer, always gets past such a
// lock, and both fit in the gap between a call's budget and the client's
// timeout.
export const LOCK_STALE_MS = 3_000;
export const LOCK_WAIT_MS = 4_000;
const LOCK_POLL_MS = 5;

// A claim is released when its call ends. One left by a process that died
// is ignored once it is older than any call can run.
export const CLAIM_STALE_MS = 90_000;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

export function claimIsLive(record: UploadRecord, owner: string, nowMs: number): boolean {
  const c = record.claim;
  return c !== undefined && c.owner !== owner && nowMs - Date.parse(c.at) < CLAIM_STALE_MS;
}

export const CLAIMED_ELSEWHERE =
  "This upload is being run right now by another server process sharing this state file. Wait for that call to finish, then call again. Nothing was sent.";

interface StateFile {
  version: 1;
  uploads: UploadRecord[];
}

export class UploadStore {
  constructor(
    readonly path: string,
    private readonly now: () => Date = () => new Date()
  ) {}

  // Read fresh on every call, so a second server process sharing the file
  // sees what the first recorded. A file that can't be parsed is an error,
  // never silently replaced: it may hold the only record of a session.
  load(): UploadRecord[] {
    if (!existsSync(this.path)) return [];
    let parsed: StateFile;
    try {
      parsed = JSON.parse(readFileSync(this.path, "utf-8"));
    } catch {
      throw new Error(
        `The upload state file ${this.path} could not be read as JSON. It is left as it is; move it aside only after checking the channel for videos it may record.`
      );
    }
    if (parsed?.version !== 1 || !Array.isArray(parsed.uploads)) {
      throw new Error(`The upload state file ${this.path} has an unexpected format. It is left as it is.`);
    }
    return parsed.uploads;
  }

  // The most recent record matching `match`.
  latest(match: (r: UploadRecord) => boolean): UploadRecord | undefined {
    const matches = this.load().filter(match);
    return matches[matches.length - 1];
  }

  allSessionUris(): string[] {
    return this.load()
      .map((r) => r.sessionUri)
      .filter((u): u is string => typeof u === "string");
  }

  // Inserts or replaces the record with this uploadId.
  put(record: UploadRecord): void {
    this.update((uploads) => this.upsert(uploads, record));
  }

  // Adds a new record after `check` accepts the records already there, in
  // one locked step, so two processes cannot both start the same file.
  insert(record: UploadRecord, check: (uploads: UploadRecord[]) => void): void {
    this.update((uploads) => {
      check(uploads);
      this.upsert(uploads, record);
    });
  }

  // Marks the record as run by `owner` and returns it as stored, or throws
  // if another live owner holds it.
  claim(uploadId: string, owner: string): UploadRecord {
    let claimed: UploadRecord | undefined;
    this.update((uploads) => {
      const r = uploads.find((u) => u.uploadId === uploadId);
      if (!r) throw new Error("The upload record is no longer in the state file. Nothing was sent.");
      if (claimIsLive(r, owner, this.now().getTime())) throw new Error(CLAIMED_ELSEWHERE);
      r.claim = { owner, at: this.now().toISOString() };
      r.updatedAt = this.now().toISOString();
      claimed = r;
    });
    return claimed!;
  }

  // Drops `owner`'s claim on the record, if it still holds it.
  release(uploadId: string, owner: string): void {
    this.update((uploads) => {
      const r = uploads.find((u) => u.uploadId === uploadId);
      if (r?.claim?.owner === owner) delete r.claim;
    });
  }

  private upsert(uploads: UploadRecord[], record: UploadRecord): void {
    record.updatedAt = this.now().toISOString();
    const i = uploads.findIndex((r) => r.uploadId === record.uploadId);
    if (i >= 0) uploads[i] = record;
    else uploads.push(record);
  }

  // Reads, changes and writes the file under the lock. The write is atomic
  // (a temporary file renamed over it) with mode 0600.
  private update(change: (uploads: UploadRecord[]) => void): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    this.withLock(() => {
      const uploads = this.load();
      change(uploads);
      const tmp = `${this.path}.${process.pid}.tmp`;
      const file: StateFile = { version: 1, uploads };
      writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.path);
    });
  }

  private withLock(fn: () => void): void {
    const lockPath = `${this.path}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        closeSync(openSync(lockPath, "wx", 0o600));
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
      let age: number;
      try {
        age = Date.now() - statSync(lockPath).mtimeMs;
      } catch {
        continue; // released between the two calls
      }
      if (age > LOCK_STALE_MS) {
        try {
          unlinkSync(lockPath);
        } catch {
          // another waiter removed it first
        }
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`The upload state file stayed locked by another process for ${LOCK_WAIT_MS / 1000} s, so this step was not recorded. Call again.`);
      }
      sleepSync(LOCK_POLL_MS);
    }
    try {
      fn();
    } finally {
      try {
        unlinkSync(lockPath);
      } catch {
        // already gone
      }
    }
  }
}
