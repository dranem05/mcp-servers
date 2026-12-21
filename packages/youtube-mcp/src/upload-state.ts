import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmod, link, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

// The record of every video upload this server has started, kept on disk so
// that whether a video exists can still be answered after the call that
// started it was cut off, the client gave up, or the server restarted.
//
// Each upload has its own record file in one directory. There is no shared
// file and no lock: a record is created with an exclusive create, so two
// processes starting the same content cannot both win, and only the
// process that owns a record ever rewrites it (a temporary file renamed
// over it). Records for different content never touch the same file.
//
// A record is found by the content fingerprint of the video file alone
// (size plus a hash of its first and last bytes); the file name is derived
// from it. The path the upload began from is kept for display only.
//
// Records for one content are numbered: <key>.<n>.json. The highest number
// is the current record. A new upload of that content (after a failed or
// abandoned one, or a deliberate upload_again) creates number n+1, so the
// records of earlier videos are kept. A process taking over an upload from
// an owner that has exited also creates n+1 (a copy naming itself as the
// owner) and then removes n, which makes the takeover exclusive too.
//
// A record holds the upload's resumable session URI while it is in
// progress. Anyone holding that URI can send bytes into the upload, so it
// is a secret: it is never put in a tool result, an error or a log, record
// files are mode 0600 in a directory of mode 0700, and the URI is deleted
// from the record once the upload completes, fails, expires or is
// abandoned. By default the directory sits beside the credentials file,
// whose refresh token is a strictly larger power over the same channel.

export type UploadState =
  // The session-start request was about to be sent or got no clear answer;
  // no video bytes were sent.
  | "starting"
  | "in_progress"
  | "completed"
  // Google confirmed the upload (HTTP 200/201) but the video id could not
  // be read from its answer. The video exists; the session is kept so a
  // status query can read the id.
  | "completed_id_unknown"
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

// The server process that runs an upload. `id` is random per process, so a
// later process that happens to get the same pid is not taken for it.
// `started` is the process's start time as `ps` reports it, which tells a
// running process with that pid apart from an unrelated one that reuses
// the pid; it is absent when it could not be read.
export interface Owner {
  pid: number;
  id: string;
  started?: string;
}

export const THIS_PROCESS: Owner = { pid: process.pid, id: randomUUID() };

export const PROCESS_START_TIMEOUT_MS = 2_000;

// The start time of process `pid` as `ps` prints it, or undefined when it
// cannot be read (no such process, no `ps`, or no answer in time). The
// locale and timezone are fixed so every server process prints the same
// text for the same process.
export function processStartTime(pid: number): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-o", "lstart=", "-p", String(pid)],
      { timeout: PROCESS_START_TIMEOUT_MS, env: { ...process.env, LC_ALL: "C", TZ: "UTC" } },
      (err, stdout) => {
        const text = String(stdout ?? "").trim();
        resolve(err || text === "" ? undefined : text);
      }
    );
  });
}

let thisProcessStart: Promise<void> | undefined;

// This process as the owner to write into a record, with its start time
// once it has been read.
export async function thisOwner(): Promise<Owner> {
  thisProcessStart ??= processStartTime(process.pid).then((s) => {
    if (s !== undefined) THIS_PROCESS.started = s;
  });
  await thisProcessStart;
  return THIS_PROCESS;
}

export interface UploadRecord {
  // Random local id, for telling records apart; not a Google id.
  uploadId: string;
  // The real path of the file when the upload began. Shown in messages
  // only; never used to find a record.
  filePath: string;
  // Size plus a hash of the file's first and last bytes.
  fingerprint: string;
  sizeBytes: number;
  mtimeMs: number;
  mimeType: string;
  chunkBytes: number;
  requested: RequestedVideo;
  state: UploadState;
  owner: Owner;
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
  // Why a failed or expired upload ended, or why a completed upload's id is unknown.
  detail?: string;
  startedAt: string;
  updatedAt: string;
}

// Whether `owner` is a server process other than this one that is still
// running: false when it is not, "running" when the process with its pid
// is the same process instance, and "unverified" when a process with its
// pid exists but whether it is the same instance cannot be told (the
// record has no start time, or it could not be read). "unverified" errs
// toward refusing rather than sending into a session twice. A process that
// exists but belongs to another user (EPERM) is checked like any other.
// The start time is only looked up for a pid that is in use.
export async function ownedByOtherLiveProcess(owner: Owner): Promise<false | "running" | "unverified"> {
  if (owner.id === THIS_PROCESS.id) return false;
  try {
    process.kill(owner.pid, 0);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EPERM") return false;
  }
  if (owner.started === undefined) return "unverified";
  const started = await processStartTime(owner.pid);
  if (started === undefined) return "unverified";
  return started === owner.started ? "running" : false;
}

// A record file as found on disk.
export interface StoredRecord {
  record: UploadRecord;
  seq: number;
  path: string;
}

// How long a record that guards nothing is kept after its last change.
export const PRUNE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

// Whether a record only describes an upload that ended without a video and
// so refuses nothing: failed, abandoned, or expired before its last bytes
// were sent. Records of a video that exists or may exist are what refuses
// a second upload of the same content, so they are kept; a record still in
// progress or starting is never prunable.
export function guardsNothing(record: UploadRecord): boolean {
  return record.state === "failed" || record.state === "abandoned" || (record.state === "expired" && !record.finalBytesSent);
}

const FINGERPRINT_RE = /^(\d+):([0-9a-f]{64})$/;
const RECORD_NAME_RE = /^(\d+-[0-9a-f]{64})\.(\d+)\.json$/;

// The file-name stem for a fingerprint.
export function recordKey(fingerprint: string): string {
  const m = FINGERPRINT_RE.exec(fingerprint);
  if (!m) throw new Error(`Not a content fingerprint: ${fingerprint}`);
  return `${m[1]}-${m[2]}`;
}

// Record writes made by this process, per directory, chained in the order
// they were made. A caller may stop waiting for a write (its call's time ran
// out) while the write still completes in the background; chaining keeps a
// later write from landing before it, and a read waits for every earlier
// write, so this process always reads back what it last wrote.
const writeChains = new Map<string, Promise<void>>();

export class UploadStore {
  constructor(
    readonly dir: string,
    private readonly now: () => Date = () => new Date()
  ) {}

  // Runs `work` after every write already queued for this directory.
  private queued<T>(work: () => Promise<T>): Promise<T> {
    const result = (writeChains.get(this.dir) ?? Promise.resolve()).then(work);
    writeChains.set(
      this.dir,
      result.then(
        () => {},
        () => {}
      )
    );
    return result;
  }

  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await chmod(this.dir, 0o700);
  }

  // Every record for this content, oldest first. A takeover briefly leaves
  // two files for one upload; the newer one is the record. A file that
  // cannot be parsed is an error and is left as it is: it may be the only
  // record of a session.
  async history(fingerprint: string): Promise<StoredRecord[]> {
    const key = recordKey(fingerprint);
    await writeChains.get(this.dir);
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const found: StoredRecord[] = [];
    for (const name of names) {
      const m = RECORD_NAME_RE.exec(name);
      if (!m || m[1] !== key) continue;
      const path = join(this.dir, name);
      let text: string;
      try {
        text = await readFile(path, "utf-8");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; // removed by a takeover
        throw e;
      }
      let record: UploadRecord;
      try {
        record = JSON.parse(text);
      } catch {
        throw new Error(
          `The upload record ${path} could not be read as JSON. It is left as it is; move it aside only after checking the channel for a video it may record.`
        );
      }
      if (typeof record?.uploadId !== "string" || record.fingerprint !== fingerprint) {
        throw new Error(`The upload record ${path} has an unexpected format. It is left as it is.`);
      }
      found.push({ record, seq: Number(m[2]), path });
    }
    found.sort((a, b) => a.seq - b.seq);
    const newest = new Map(found.map((f) => [f.record.uploadId, f.seq]));
    return found.filter((f) => newest.get(f.record.uploadId) === f.seq);
  }

  // Removes records that guard nothing (see guardsNothing) and were last
  // changed more than PRUNE_AFTER_MS ago. Such a record is never written
  // again, so removing it races with no writer. Files that cannot be read
  // or parsed are left alone. Returns the paths removed.
  async prune(): Promise<string[]> {
    let names: string[];
    try {
      names = await readdir(this.dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw e;
    }
    const cutoff = this.now().getTime() - PRUNE_AFTER_MS;
    const removed: string[] = [];
    for (const name of names) {
      if (!RECORD_NAME_RE.test(name)) continue;
      const path = join(this.dir, name);
      let record: UploadRecord;
      try {
        record = JSON.parse(await readFile(path, "utf-8"));
      } catch {
        continue;
      }
      const changed = Date.parse(record?.updatedAt);
      if (!guardsNothing(record) || !(changed < cutoff)) continue;
      try {
        await unlink(path);
        removed.push(path);
      } catch {
        // Already gone, or not removable; either way nothing to do.
      }
    }
    return removed;
  }

  // Writes `record` as number `seq` for its content, only if that file does
  // not exist. Returns undefined when another process got there first. The
  // record is written in full to a temporary file and then hard-linked into
  // place, which fails if the name exists, so no reader ever sees a partly
  // written record.
  create(record: UploadRecord, seq: number): Promise<StoredRecord | undefined> {
    return this.queued(() => this.createNow(record, seq));
  }

  private async createNow(record: UploadRecord, seq: number): Promise<StoredRecord | undefined> {
    await this.ensureDir();
    const path = join(this.dir, `${recordKey(record.fingerprint)}.${seq}.json`);
    record.updatedAt = this.now().toISOString();
    const tmp = await this.writeTemp(path, JSON.stringify(record, null, 2));
    try {
      await link(tmp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EEXIST") return undefined;
      throw e;
    } finally {
      await unlink(tmp).catch(() => {});
    }
    return { record, seq, path };
  }

  // Rewrites a record this process owns. The record's content is taken
  // now, not when the queued write runs.
  save(entry: StoredRecord): Promise<void> {
    entry.record.updatedAt = this.now().toISOString();
    const text = JSON.stringify(entry.record, null, 2);
    return this.queued(async () => {
      const tmp = await this.writeTemp(entry.path, text);
      try {
        await rename(tmp, entry.path);
      } catch (e) {
        await unlink(tmp).catch(() => {});
        throw e;
      }
    });
  }

  // Makes this process the owner of an upload whose owner has exited.
  // Returns undefined when another process took it over, or started a new
  // upload of the same content, first.
  async takeOver(entry: StoredRecord): Promise<StoredRecord | undefined> {
    const record: UploadRecord = { ...entry.record, owner: await thisOwner() };
    return this.queued(async () => {
      const taken = await this.createNow(record, entry.seq + 1);
      if (!taken) return undefined;
      await unlink(entry.path).catch(() => {});
      return taken;
    });
  }

  private async writeTemp(target: string, text: string): Promise<string> {
    const tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tmp, text, { mode: 0o600, flag: "wx" });
    await chmod(tmp, 0o600);
    return tmp;
  }
}
