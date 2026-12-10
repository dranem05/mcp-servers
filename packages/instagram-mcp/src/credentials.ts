import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { buildUrl, FetchLike, graphGet } from "./graph.js";

export interface Credentials {
  access_token: string;
  obtained_at: string; // ISO
  expires_at: string; // ISO
  user_id?: string;
  username?: string;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

// A token generated in the App Dashboard, and a refreshed token, are both
// documented as valid for 60 days.
export const TOKEN_LIFETIME_DAYS = 60;
// Meta only refreshes a token that is at least 24 hours old.
export const MIN_REFRESH_AGE_MS = DAY_MS;
// Refresh once fewer than this many days remain, leaving a wide margin
// for a server that is only started occasionally.
export const REFRESH_WITHIN_MS = 45 * DAY_MS;

export function credentialsPath(tokenDir: string, slug: string): string {
  return join(tokenDir, `instagram-${slug}-credentials.json`);
}

export function saveTokenCommand(slug: string, tokenDir?: string): string {
  return `pbpaste | instagram-mcp save-token --slug ${slug}${tokenDir ? ` --token-dir ${tokenDir}` : ""}`;
}

const GENERATE_TOKEN_STEP =
  "Generate a new token in the Meta App Dashboard (your app > Instagram > API setup with Instagram login > Generate token)";

export function readCredentials(path: string, slug: string, tokenDir?: string): Credentials {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch {
    throw new Error(
      `Credentials file not found: ${path}\n${GENERATE_TOKEN_STEP}, copy it, then run: ${saveTokenCommand(slug, tokenDir)}`
    );
  }
  let creds: Partial<Credentials>;
  try {
    creds = JSON.parse(raw);
  } catch {
    throw new Error(`Credentials file is not valid JSON: ${path}\nRe-create it with: ${saveTokenCommand(slug, tokenDir)}`);
  }
  if (!creds.access_token || !creds.obtained_at || !creds.expires_at) {
    throw new Error(
      `Credentials file missing required fields (access_token, obtained_at, expires_at): ${path}\nRe-create it with: ${saveTokenCommand(slug, tokenDir)}`
    );
  }
  return creds as Credentials;
}

// Writes the file atomically (temp file in the same directory, then rename)
// with mode 0600, so a reader never sees a partial file and the token is
// never world- or group-readable.
export function writeCredentialsAtomic(path: string, creds: Credentials): void {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = join(dir, `.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify(creds, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

export type RefreshDecision = "expired" | "refresh" | "none";

export function refreshDecision(creds: Credentials, now: Date): RefreshDecision {
  const nowMs = now.getTime();
  const expiresMs = Date.parse(creds.expires_at);
  const obtainedMs = Date.parse(creds.obtained_at);
  if (Number.isNaN(expiresMs) || nowMs >= expiresMs) return "expired";
  const oldEnough = !Number.isNaN(obtainedMs) && nowMs - obtainedMs >= MIN_REFRESH_AGE_MS;
  const expiringSoon = expiresMs - nowMs <= REFRESH_WITHIN_MS;
  return oldEnough && expiringSoon ? "refresh" : "none";
}

export function expiredTokenMessage(creds: Credentials, slug: string, tokenDir?: string): string {
  return (
    `The Instagram access token expired on ${creds.expires_at} and an expired token cannot be refreshed.\n` +
    `${GENERATE_TOKEN_STEP}, copy it, then run: ${saveTokenCommand(slug, tokenDir)}`
  );
}

export interface TokenState {
  creds: Credentials;
  warnings: string[];
}

export interface TokenManagerOptions {
  slug: string;
  tokenDir: string;
  // Only used in user-facing messages, so the suggested command matches
  // how the server was started.
  tokenDirIsDefault?: boolean;
  fetch: FetchLike;
  now: () => Date;
}

// Reads the credentials file on every call (so a token saved with
// save-token takes effect without a restart), refreshes it when due, and
// remembers every token it has handled so outputs can be redacted.
export class TokenManager {
  private readonly opts: TokenManagerOptions;
  private inFlight: Promise<TokenState> | null = null;
  private readonly seen = new Set<string>();

  constructor(opts: TokenManagerOptions) {
    this.opts = opts;
  }

  get path(): string {
    return credentialsPath(this.opts.tokenDir, this.opts.slug);
  }

  knownSecrets(): Iterable<string> {
    return this.seen;
  }

  async get(): Promise<TokenState> {
    // One refresh at a time per process; concurrent tool calls share it.
    if (!this.inFlight) {
      this.inFlight = this.load().finally(() => {
        this.inFlight = null;
      });
    }
    return this.inFlight;
  }

  private async load(): Promise<TokenState> {
    const { slug, tokenDir, tokenDirIsDefault } = this.opts;
    const dirForMessages = tokenDirIsDefault ? undefined : tokenDir;
    const creds = readCredentials(this.path, slug, dirForMessages);
    this.seen.add(creds.access_token);
    const now = this.opts.now();
    const decision = refreshDecision(creds, now);
    if (decision === "expired") throw new Error(expiredTokenMessage(creds, slug, dirForMessages));
    if (decision === "none") return { creds, warnings: [] };

    try {
      const refreshed = await refreshToken(this.opts.fetch, creds, now);
      this.seen.add(refreshed.access_token);
      writeCredentialsAtomic(this.path, refreshed);
      return { creds: refreshed, warnings: [] };
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return {
        creds,
        warnings: [
          `Token refresh failed, so the current token is still in use (it expires ${creds.expires_at}). Refresh error: ${msg}`,
        ],
      };
    }
  }
}

// GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token
// Returns {access_token, token_type, expires_in}.
export async function refreshToken(fetchFn: FetchLike, creds: Credentials, now: Date): Promise<Credentials> {
  const url = buildUrl(undefined, "refresh_access_token", { grant_type: "ig_refresh_token" });
  const body = await graphGet(fetchFn, url, creds.access_token);
  const token = typeof body?.access_token === "string" ? body.access_token : "";
  if (!token) throw new Error("refresh_access_token returned no access_token.");
  const expiresIn = Number(body?.expires_in);
  const lifetimeMs = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : TOKEN_LIFETIME_DAYS * DAY_MS;
  return {
    ...creds,
    access_token: token,
    obtained_at: now.toISOString(),
    expires_at: new Date(now.getTime() + lifetimeMs).toISOString(),
  };
}
