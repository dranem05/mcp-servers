import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";

// The token is a Business Integration System User access token from a
// Unified login configuration. Whether it expires depends on that
// configuration, so expires_at is null when no expiry is known.
export interface Credentials {
  access_token: string;
  obtained_at: string; // ISO
  expires_at: string | null; // ISO, or null for no known expiry
  // The Instagram professional account the tools read, from
  // /me/assigned_instagram_accounts.
  user_id?: string;
  username?: string;
}

const DAY_MS = 24 * 60 * 60 * 1000;

// Tool output warns once fewer than this many days remain before expires_at.
export const EXPIRY_WARNING_DAYS = 14;

// The slug becomes part of a file name, so it is limited to characters that
// can't change the directory or need quoting.
const SLUG_RE = /^[A-Za-z0-9_-]+$/;

export function assertSlug(slug: string): void {
  if (!SLUG_RE.test(slug)) {
    throw new Error(`Invalid slug ${JSON.stringify(slug)}: use only letters, digits, '_' and '-'.`);
  }
}

export function credentialsPath(tokenDir: string, slug: string): string {
  assertSlug(slug);
  return join(tokenDir, `instagram-${slug}-credentials.json`);
}

// POSIX single-quoting, so a suggested command works for any path.
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function saveTokenCommand(slug: string, tokenDir?: string): string {
  return `pbpaste | instagram-mcp save-token --slug ${slug}${tokenDir ? ` --token-dir ${shellQuote(tokenDir)}` : ""}`;
}

export const GENERATE_TOKEN_STEP =
  "Generate a new token in the Meta App Dashboard (your app's Unified login configuration > Generate access tokens > Generate token)";

export function readCredentials(path: string, slug: string, tokenDir?: string): Credentials {
  let raw: string;
  try {
    raw = readFileSync(path, "utf-8");
  } catch (e) {
    const code = (e as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT") {
      throw new Error(
        `Credentials file not found: ${path}\n${GENERATE_TOKEN_STEP}, copy it, then run: ${saveTokenCommand(slug, tokenDir)}`
      );
    }
    throw new Error(
      `Could not read credentials file ${path} (${code ?? (e instanceof Error ? e.message : String(e))}). ` +
        "Check that the file and its directory exist as expected and are readable by the user running the server (the file should be mode 0600 and owned by that user)."
    );
  }
  let creds: Partial<Credentials>;
  try {
    creds = JSON.parse(raw);
  } catch {
    throw new Error(`Credentials file is not valid JSON: ${path}\nRe-create it with: ${saveTokenCommand(slug, tokenDir)}`);
  }
  if (!creds.access_token || !creds.obtained_at) {
    throw new Error(
      `Credentials file missing required fields (access_token, obtained_at): ${path}\nRe-create it with: ${saveTokenCommand(slug, tokenDir)}`
    );
  }
  const expires = creds.expires_at ?? null;
  if (expires !== null && (typeof expires !== "string" || Number.isNaN(Date.parse(expires)))) {
    throw new Error(
      `Credentials file has an invalid expires_at (expected an ISO date-time or null): ${path}\nRe-create it with: ${saveTokenCommand(slug, tokenDir)}`
    );
  }
  return { ...(creds as Credentials), expires_at: expires };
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

export type ExpiryStatus =
  | { kind: "unknown" }
  | { kind: "ok"; daysLeft: number }
  | { kind: "soon"; daysLeft: number }
  | { kind: "expired" };

export function expiryStatus(creds: Credentials, now: Date): ExpiryStatus {
  if (creds.expires_at === null) return { kind: "unknown" };
  const msLeft = Date.parse(creds.expires_at) - now.getTime();
  if (Number.isNaN(msLeft) || msLeft <= 0) return { kind: "expired" };
  const daysLeft = Math.floor(msLeft / DAY_MS);
  return msLeft < EXPIRY_WARNING_DAYS * DAY_MS ? { kind: "soon", daysLeft } : { kind: "ok", daysLeft };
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
  now: () => Date;
}

// Reads the credentials file on every call, so a token saved with
// save-token takes effect without a restart. Checks the recorded expiry,
// and remembers every token it has handled so outputs can be redacted.
export class TokenManager {
  private readonly opts: TokenManagerOptions;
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

  get(): TokenState {
    const { slug, tokenDir, tokenDirIsDefault } = this.opts;
    const dirForMessages = tokenDirIsDefault ? undefined : tokenDir;
    const creds = readCredentials(this.path, slug, dirForMessages);
    this.seen.add(creds.access_token);
    const status = expiryStatus(creds, this.opts.now());
    const command = saveTokenCommand(slug, dirForMessages);
    if (status.kind === "expired") {
      throw new Error(
        `The access token's recorded expiry (${creds.expires_at}) has passed.\n${GENERATE_TOKEN_STEP}, copy it, then run: ${command} --expires-at <date> (leave out --expires-at if the new token never expires).`
      );
    }
    if (status.kind === "soon") {
      return {
        creds,
        warnings: [
          `The access token expires ${creds.expires_at} (${status.daysLeft} days left). Before then: ${GENERATE_TOKEN_STEP}, then run: ${command}`,
        ],
      };
    }
    return { creds, warnings: [] };
  }
}
