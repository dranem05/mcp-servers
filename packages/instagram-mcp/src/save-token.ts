import { FetchLike, redact } from "./graph.js";
import { assertSlug, Credentials, credentialsPath, writeCredentialsAtomic } from "./credentials.js";
import { chooseAccount, listAssignedAccounts } from "./accounts.js";
import { toUnix } from "./dates.js";

export interface SaveTokenOptions {
  slug: string;
  tokenDir: string;
  apiVersion: string;
  token: string;
  // Username or id of the Instagram account, needed when the token can read
  // more than one.
  account?: string;
  // When the token expires, as chosen in the Unified login configuration;
  // blank or absent means no known expiry.
  expiresAt?: string;
  fetch: FetchLike;
  now: () => Date;
}

export interface SavedToken {
  username?: string;
  user_id: string;
  expires_at: string | null;
  path: string;
}

// Parses --expires-at: YYYY-MM-DD (the end of that day, 23:59:59 UTC, so
// today's date is accepted), an ISO 8601 date-time with a timezone, or blank
// for no known expiry.
export function parseExpiresAt(value: string | undefined, now: Date): string | null {
  if (value === undefined || value.trim() === "") return null;
  const iso = new Date(toUnix("--expires-at", value, "end") * 1000).toISOString();
  if (Date.parse(iso) <= now.getTime()) throw new Error(`--expires-at ${value} is already past.`);
  return iso;
}

// Validates the token by listing the Instagram accounts assigned to it,
// picks one, and stores the token with that account's id and username.
export async function saveToken(opts: SaveTokenOptions): Promise<SavedToken> {
  assertSlug(opts.slug);
  const now = opts.now();
  const expiresAt = parseExpiresAt(opts.expiresAt, now);
  const token = opts.token.trim();
  if (!token) throw new Error("No token on stdin. Copy the token from the Meta App Dashboard and pipe it in, e.g. pbpaste | instagram-mcp save-token --slug <name>");
  if (/\s/.test(token)) throw new Error("The input contains whitespace inside the token; pipe in only the token itself.");

  const accounts = await listAssignedAccounts(opts.fetch, opts.apiVersion, token);
  const account = chooseAccount(accounts, opts.account, "pass --account <username-or-id> to pick one");
  const creds: Credentials = {
    access_token: token,
    obtained_at: now.toISOString(),
    expires_at: expiresAt,
    user_id: account.id,
    ...(account.username ? { username: account.username } : {}),
  };
  const path = credentialsPath(opts.tokenDir, opts.slug);
  writeCredentialsAtomic(path, creds);
  return { username: creds.username, user_id: account.id, expires_at: expiresAt, path };
}

async function readAll(stream: AsyncIterable<Buffer | string>): Promise<string> {
  let out = "";
  for await (const chunk of stream) out += typeof chunk === "string" ? chunk : chunk.toString("utf-8");
  return out;
}

export interface RunSaveTokenIo {
  stdin: AsyncIterable<Buffer | string> & { isTTY?: boolean };
  out: (line: string) => void;
  err: (line: string) => void;
}

// CLI wrapper: reads the token from stdin so it never lands in shell history
// or a chat transcript, and prints only the username and expiry. Returns
// the process exit code.
export async function runSaveToken(
  opts: Omit<SaveTokenOptions, "token">,
  io: RunSaveTokenIo
): Promise<number> {
  if (io.stdin.isTTY) io.err("Paste the token, then press Enter and Ctrl-D.");
  let token = "";
  try {
    token = await readAll(io.stdin);
    const saved = await saveToken({ ...opts, token });
    const who = saved.username ?? `account id ${saved.user_id}`;
    io.out(`Saved Instagram token for ${who}, ${saved.expires_at ? `expires ${saved.expires_at}` : "no known expiry"}.`);
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    io.err(`save-token failed: ${redact(msg, [token, token.trim()])}`);
    return 1;
  }
}
