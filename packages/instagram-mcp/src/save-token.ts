import { buildUrl, FetchLike, graphGet, redact } from "./graph.js";
import { assertSlug, Credentials, credentialsPath, TOKEN_LIFETIME_DAYS, writeCredentialsAtomic } from "./credentials.js";

export interface SaveTokenOptions {
  slug: string;
  tokenDir: string;
  apiVersion: string;
  token: string;
  fetch: FetchLike;
  now: () => Date;
}

export interface SavedToken {
  username?: string;
  user_id?: string;
  expires_at: string;
  path: string;
}

// Validates the token against /me, then stores it with obtained_at=now and
// expires_at=now+60 days (the documented lifetime of a token generated in
// the App Dashboard).
export async function saveToken(opts: SaveTokenOptions): Promise<SavedToken> {
  assertSlug(opts.slug);
  const token = opts.token.trim();
  if (!token) throw new Error("No token on stdin. Copy the token from the Meta App Dashboard and pipe it in, e.g. pbpaste | instagram-mcp save-token --slug <name>");
  if (/\s/.test(token)) throw new Error("The input contains whitespace inside the token; pipe in only the token itself.");

  const me = await graphGet(opts.fetch, buildUrl(opts.apiVersion, "me", { fields: "user_id,username" }), token);
  const now = opts.now();
  const creds: Credentials = {
    access_token: token,
    obtained_at: now.toISOString(),
    expires_at: new Date(now.getTime() + TOKEN_LIFETIME_DAYS * 86_400_000).toISOString(),
    ...(me?.user_id !== undefined ? { user_id: String(me.user_id) } : {}),
    ...(typeof me?.username === "string" ? { username: me.username } : {}),
  };
  const path = credentialsPath(opts.tokenDir, opts.slug);
  writeCredentialsAtomic(path, creds);
  return { username: creds.username, user_id: creds.user_id, expires_at: creds.expires_at, path };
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
    io.out(`Saved Instagram token for ${saved.username ?? "(username not returned)"}, expires ${saved.expires_at.slice(0, 10)}.`);
    return 0;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    io.err(`save-token failed: ${redact(msg, [token, token.trim()])}`);
    return 1;
  }
}
