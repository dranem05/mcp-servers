import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Credentials,
  credentialsPath,
  expiryStatus,
  readCredentials,
  renewCommand,
  saveTokenCommand,
  TokenManager,
  writeCredentialsAtomic,
} from "./credentials.js";
import { FAKE_TOKEN, FAKE_TOKEN_2, FAKE_USER_ID, FAKE_USERNAME } from "./testing.js";

const root = mkdtempSync(join(tmpdir(), "instagram-mcp-creds-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const freshDir = () => join(root, `d${n++}`);

const DAY = 86_400_000;
const NOW = new Date("2026-06-15T12:00:00Z");
const iso = (msFromNow: number) => new Date(NOW.getTime() + msFromNow).toISOString();
const creds = (expiresInMs: number | null): Credentials => ({
  access_token: FAKE_TOKEN,
  obtained_at: iso(-DAY),
  expires_at: expiresInMs === null ? null : iso(expiresInMs),
  user_id: FAKE_USER_ID,
  username: FAKE_USERNAME,
});
const mode = (p: string) => statSync(p).mode & 0o777;

test("expiry status: null means no known expiry", () => {
  assert.deepEqual(expiryStatus(creds(null), NOW), { kind: "unknown" });
});

test("expiry status: 14 days or more is ok, under 14 days is soon, past is expired", () => {
  assert.deepEqual(expiryStatus(creds(40 * DAY), NOW), { kind: "ok", daysLeft: 40 });
  assert.deepEqual(expiryStatus(creds(14 * DAY), NOW), { kind: "ok", daysLeft: 14 });
  assert.deepEqual(expiryStatus(creds(14 * DAY - 1), NOW), { kind: "soon", daysLeft: 13 });
  assert.deepEqual(expiryStatus(creds(-1), NOW), { kind: "expired" });
  assert.deepEqual(expiryStatus(creds(0), NOW), { kind: "expired" });
});

test("atomic write creates the file with mode 0600 and leaves no temp file", () => {
  const dir = freshDir();
  const p = credentialsPath(dir, "test");
  writeCredentialsAtomic(p, creds(null));
  assert.equal(mode(p), 0o600);
  assert.equal(mode(dir), 0o700);
  assert.deepEqual(readdirSync(dir), ["instagram-test-credentials.json"]);
  const saved = JSON.parse(readFileSync(p, "utf-8"));
  assert.equal(saved.access_token, FAKE_TOKEN);
  assert.equal(saved.expires_at, null);
});

test("atomic write replaces a group-readable file with a 0600 one", () => {
  const dir = freshDir();
  const p = credentialsPath(dir, "test");
  writeCredentialsAtomic(p, creds(null));
  writeFileSync(p, "{}");
  chmodSync(p, 0o644);
  writeCredentialsAtomic(p, { ...creds(null), access_token: FAKE_TOKEN_2 });
  assert.equal(mode(p), 0o600);
  assert.equal(JSON.parse(readFileSync(p, "utf-8")).access_token, FAKE_TOKEN_2);
});

function manager(dir: string) {
  return new TokenManager({ slug: "test", tokenDir: dir, now: () => NOW });
}

function withCreds(c: Credentials | Record<string, unknown>): TokenManager {
  const dir = freshDir();
  writeCredentialsAtomic(credentialsPath(dir, "test"), c as Credentials);
  return manager(dir);
}

test("a missing credentials file names the path and the save-token command", () => {
  assert.throws(() => manager(freshDir()).get(), (e: Error) => {
    assert.match(e.message, /Credentials file not found: .*instagram-test-credentials\.json/);
    assert.match(e.message, /Unified login configuration/);
    assert.match(e.message, /pbpaste \| instagram-mcp save-token --slug test --token-dir '/);
    return true;
  });
});

test("a token with no known expiry is used with no warning", () => {
  const state = withCreds(creds(null)).get();
  assert.equal(state.creds.access_token, FAKE_TOKEN);
  assert.equal(state.creds.expires_at, null);
  assert.deepEqual(state.warnings, []);
});

test("a file without expires_at is read as no known expiry", () => {
  const { expires_at: _omit, ...rest } = creds(null);
  const state = withCreds(rest).get();
  assert.equal(state.creds.expires_at, null);
  assert.deepEqual(state.warnings, []);
});

test("a token with more than 14 days left is used with no warning", () => {
  assert.deepEqual(withCreds(creds(30 * DAY)).get().warnings, []);
});

test("a token with under 14 days left warns with the days left and the fix", () => {
  const state = withCreds(creds(5 * DAY)).get();
  assert.equal(state.creds.access_token, FAKE_TOKEN);
  assert.equal(state.warnings.length, 1);
  assert.match(state.warnings[0], /5 days left/);
  assert.match(state.warnings[0], /Generate a new token/);
  assert.match(state.warnings[0], /save-token --slug test --token-dir \S+ --expires-at <new expiry date>/);
  assert.match(state.warnings[0], /Pass the new token's expiry as --expires-at/);
  assert.ok(!state.warnings[0].includes(FAKE_TOKEN));
});

test("a token past its recorded expiry gives an actionable error", () => {
  assert.throws(() => withCreds(creds(-DAY)).get(), (e: Error) => {
    assert.match(e.message, /recorded expiry .* has passed/);
    assert.match(e.message, /Generate a new token in the Meta App Dashboard/);
    assert.match(e.message, /save-token --slug test --token-dir \S+ --expires-at <new expiry date>/);
    assert.match(e.message, /Pass the new token's expiry as --expires-at/);
    assert.ok(!e.message.includes(FAKE_TOKEN));
    return true;
  });
});

test("renewCommand adds --expires-at and its explanation only when the current token has an expiry", () => {
  assert.equal(renewCommand("s", undefined, false), "pbpaste | instagram-mcp save-token --slug s");
  assert.equal(renewCommand("s", undefined, false, " --account <username-or-id>"), "pbpaste | instagram-mcp save-token --slug s --account <username-or-id>");
  const withExpiry = renewCommand("s", undefined, true, " --account <username-or-id>");
  assert.match(withExpiry, /^pbpaste \| instagram-mcp save-token --slug s --account <username-or-id> --expires-at <new expiry date>\n/);
  assert.match(withExpiry, /no known expiry and expiry checks stop/);
});

test("expires_at must be strict ISO 8601 with a timezone, or null", () => {
  for (const bad of ["soon", "2026-08-14", "2026-08-14T10:00:00", "2026-08-14 10:00:00Z", "Aug 14 2026", "2026-02-30T10:00:00Z", 1786000000]) {
    assert.throws(
      () => withCreds({ ...creds(null), expires_at: bad as any }).get(),
      (e: Error) => /invalid expires_at \(expected an ISO 8601 date-time with a timezone, or null\)/.test(e.message) && /--expires-at <new expiry date>/.test(e.message),
      String(bad)
    );
  }
  for (const good of ["2026-08-14T10:00:00Z", "2026-08-14T10:00:00.000+02:00", "2026-08-14T10:00-0400"]) {
    assert.equal(withCreds({ ...creds(null), expires_at: good }).get().creds.expires_at, good);
  }
});

test("the token manager remembers every token it read, for redaction", () => {
  const dir = freshDir();
  const p = credentialsPath(dir, "test");
  const tm = manager(dir);
  writeCredentialsAtomic(p, creds(null));
  tm.get();
  writeCredentialsAtomic(p, { ...creds(null), access_token: FAKE_TOKEN_2 });
  assert.equal(tm.get().creds.access_token, FAKE_TOKEN_2, "a newly saved token is picked up without a restart");
  assert.deepEqual([...tm.knownSecrets()].sort(), [FAKE_TOKEN, FAKE_TOKEN_2].sort());
});

test("an unreadable credentials file reports the error code, not 'not found'", () => {
  const dir = freshDir();
  const p = credentialsPath(dir, "test");
  writeCredentialsAtomic(p, creds(null));
  chmodSync(p, 0o000);
  try {
    assert.throws(() => readCredentials(p, "test"), (e: Error) => {
      assert.match(e.message, /Could not read credentials file .* \(EACCES\)/);
      assert.match(e.message, /readable by the user/);
      assert.doesNotMatch(e.message, /not found/);
      return true;
    });
  } finally {
    chmodSync(p, 0o600);
  }
});

test("slugs that could change the path or need quoting are rejected", () => {
  for (const bad of ["../x", "a b", "", "a/b", "x.y", "$(id)"]) {
    assert.throws(() => credentialsPath("/tmp", bad), /Invalid slug/, bad);
  }
  assert.equal(credentialsPath("/tmp", "My_slug-2"), "/tmp/instagram-My_slug-2-credentials.json");
});

test("the suggested save-token command quotes the token dir", () => {
  assert.equal(saveTokenCommand("s", "/a dir/it's"), "pbpaste | instagram-mcp save-token --slug s --token-dir '/a dir/it'\\''s'");
  assert.equal(saveTokenCommand("s"), "pbpaste | instagram-mcp save-token --slug s");
});
