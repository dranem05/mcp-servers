import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Credentials,
  credentialsPath,
  refreshDecision,
  TokenManager,
  writeCredentialsAtomic,
} from "./credentials.js";
import { FAKE_TOKEN, FAKE_TOKEN_2, FAKE_USER_ID, FAKE_USERNAME, fakeFetch } from "./testing.js";

const root = mkdtempSync(join(tmpdir(), "instagram-mcp-creds-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const freshDir = () => join(root, `d${n++}`);

const DAY = 86_400_000;
const NOW = new Date("2026-06-15T12:00:00Z");
const iso = (msFromNow: number) => new Date(NOW.getTime() + msFromNow).toISOString();
const creds = (obtainedAgoMs: number, expiresInMs: number): Credentials => ({
  access_token: FAKE_TOKEN,
  obtained_at: iso(-obtainedAgoMs),
  expires_at: iso(expiresInMs),
  user_id: FAKE_USER_ID,
  username: FAKE_USERNAME,
});
const mode = (p: string) => statSync(p).mode & 0o777;

test("refresh decision: younger than 24h never refreshes, even close to expiry", () => {
  assert.equal(refreshDecision(creds(23 * 3_600_000, 10 * DAY), NOW), "none");
});

test("refresh decision: at least 24h old and expiring within 45 days refreshes", () => {
  assert.equal(refreshDecision(creds(DAY, 45 * DAY), NOW), "refresh");
  assert.equal(refreshDecision(creds(20 * DAY, 40 * DAY), NOW), "refresh");
});

test("refresh decision: more than 45 days left does not refresh", () => {
  assert.equal(refreshDecision(creds(2 * DAY, 46 * DAY), NOW), "none");
});

test("refresh decision: past expires_at is expired", () => {
  assert.equal(refreshDecision(creds(61 * DAY, -1), NOW), "expired");
  assert.equal(refreshDecision({ ...creds(DAY, DAY), expires_at: "not a date" }, NOW), "expired");
});

test("atomic write creates the file with mode 0600 and leaves no temp file", () => {
  const dir = freshDir();
  const p = credentialsPath(dir, "test");
  writeCredentialsAtomic(p, creds(0, 60 * DAY));
  assert.equal(mode(p), 0o600);
  assert.equal(mode(dir), 0o700);
  assert.deepEqual(readdirSync(dir), ["instagram-test-credentials.json"]);
  assert.equal(JSON.parse(readFileSync(p, "utf-8")).access_token, FAKE_TOKEN);
});

test("atomic write replaces a group-readable file with a 0600 one", () => {
  const dir = freshDir();
  const p = credentialsPath(dir, "test");
  writeCredentialsAtomic(p, creds(0, 60 * DAY));
  writeFileSync(p, "{}");
  chmodSync(p, 0o644);
  assert.equal(mode(p), 0o644);
  writeCredentialsAtomic(p, { ...creds(0, 60 * DAY), access_token: FAKE_TOKEN_2 });
  assert.equal(mode(p), 0o600);
  assert.equal(JSON.parse(readFileSync(p, "utf-8")).access_token, FAKE_TOKEN_2);
});

function manager(dir: string, route: Parameters<typeof fakeFetch>[0]) {
  const ff = fakeFetch(route);
  const tm = new TokenManager({ slug: "test", tokenDir: dir, fetch: ff.fetch, now: () => NOW });
  return { tm, calls: ff.calls };
}

test("a missing credentials file names the path and the save-token command", async () => {
  const dir = freshDir();
  const { tm, calls } = manager(dir, () => undefined);
  await assert.rejects(tm.get(), (e: Error) => {
    assert.match(e.message, /Credentials file not found: .*instagram-test-credentials\.json/);
    assert.match(e.message, /Generate a new token in the Meta App Dashboard/);
    assert.match(e.message, /pbpaste \| instagram-mcp save-token --slug test --token-dir /);
    return true;
  });
  assert.equal(calls.length, 0);
});

test("a fresh token is used as-is with no API call", async () => {
  const dir = freshDir();
  writeCredentialsAtomic(credentialsPath(dir, "test"), creds(3_600_000, 60 * DAY));
  const { tm, calls } = manager(dir, () => undefined);
  const state = await tm.get();
  assert.equal(state.creds.access_token, FAKE_TOKEN);
  assert.deepEqual(state.warnings, []);
  assert.equal(calls.length, 0);
});

test("a due token is refreshed with a GET and the new token is written atomically", async () => {
  const dir = freshDir();
  const p = credentialsPath(dir, "test");
  writeCredentialsAtomic(p, creds(20 * DAY, 40 * DAY));
  const { tm, calls } = manager(dir, (u) =>
    u.pathname === "/refresh_access_token" ? { body: { access_token: FAKE_TOKEN_2, token_type: "bearer", expires_in: 5_184_000 } } : undefined
  );
  const state = await tm.get();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url.host, "graph.instagram.com");
  assert.equal(calls[0].url.searchParams.get("grant_type"), "ig_refresh_token");
  assert.equal(calls[0].url.searchParams.get("access_token"), FAKE_TOKEN);

  const saved = JSON.parse(readFileSync(p, "utf-8"));
  assert.equal(saved.access_token, FAKE_TOKEN_2);
  assert.equal(saved.obtained_at, NOW.toISOString());
  assert.equal(saved.expires_at, iso(5_184_000 * 1000));
  assert.equal(saved.user_id, FAKE_USER_ID);
  assert.equal(saved.username, FAKE_USERNAME);
  assert.equal(mode(p), 0o600);
  assert.equal(state.creds.access_token, FAKE_TOKEN_2);
  assert.deepEqual(state.warnings, []);
  assert.deepEqual([...tm.knownSecrets()].sort(), [FAKE_TOKEN, FAKE_TOKEN_2].sort());
});

test("a failed refresh keeps the current token, warns, and never shows the token", async () => {
  const dir = freshDir();
  const p = credentialsPath(dir, "test");
  writeCredentialsAtomic(p, creds(20 * DAY, 40 * DAY));
  const { tm } = manager(dir, () => ({
    status: 400,
    body: { error: { message: `Session has expired for token ${FAKE_TOKEN}`, code: 190 } },
  }));
  const state = await tm.get();
  assert.equal(state.creds.access_token, FAKE_TOKEN);
  assert.equal(state.warnings.length, 1);
  assert.match(state.warnings[0], /Token refresh failed/);
  assert.ok(!state.warnings[0].includes(FAKE_TOKEN));
  assert.equal(JSON.parse(readFileSync(p, "utf-8")).access_token, FAKE_TOKEN);
});

test("an expired token gives an actionable error and makes no API call", async () => {
  const dir = freshDir();
  writeCredentialsAtomic(credentialsPath(dir, "test"), creds(61 * DAY, -DAY));
  const { tm, calls } = manager(dir, () => undefined);
  await assert.rejects(tm.get(), (e: Error) => {
    assert.match(e.message, /expired on .* cannot be refreshed/);
    assert.match(e.message, /Generate a new token in the Meta App Dashboard/);
    assert.match(e.message, /save-token --slug test/);
    assert.ok(!e.message.includes(FAKE_TOKEN));
    return true;
  });
  assert.equal(calls.length, 0);
});
