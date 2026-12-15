import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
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
  // The file's real path (symlinks resolved); the key uploads are matched on.
  filePath: string;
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
  startedAt: string;
  updatedAt: string;
}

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

  // The most recent record for a file, by real path.
  latestFor(realPath: string): UploadRecord | undefined {
    const matches = this.load().filter((r) => r.filePath === realPath);
    return matches[matches.length - 1];
  }

  allSessionUris(): string[] {
    return this.load()
      .map((r) => r.sessionUri)
      .filter((u): u is string => typeof u === "string");
  }

  // Inserts or replaces the record with this uploadId, then writes the file
  // atomically (a temporary file renamed over it) with mode 0600.
  put(record: UploadRecord): void {
    record.updatedAt = this.now().toISOString();
    const uploads = this.load();
    const i = uploads.findIndex((r) => r.uploadId === record.uploadId);
    if (i >= 0) uploads[i] = record;
    else uploads.push(record);
    const dir = dirname(this.path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    const file: StateFile = { version: 1, uploads };
    writeFileSync(tmp, JSON.stringify(file, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }
}
