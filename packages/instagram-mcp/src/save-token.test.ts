import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { runSaveToken } from "./save-token.js";
import { FAKE_TOKEN, FAKE_USER_ID, FAKE_USER_ID_2, FAKE_USERNAME, FAKE_USERNAME_2, fakeFetch, Route } from "./testing.js";

const root = mkdtempSync(join(tmpdir(), "instagram-mcp-save-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const NOW = new Date("2026-06-15T12:00:00Z");

async function run(stdinText: string, route: Route, extra: { slug?: string; account?: string; expiresAt?: string } = {}) {
  const slug = extra.slug ?? "test";
  const dir = join(root, `s${n++}`);
  const ff = fakeFetch(route);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSaveToken(
    { slug, tokenDir: dir, apiVersion: "v27.0", account: extra.account, expiresAt: extra.expiresAt, fetch: ff.fetch, now: () => NOW },
    { stdin: Readable.from([Buffer.from(stdinText)]), out: (l) => out.push(l), err: (l) => err.push(l) }
  );
  const path = join(dir, `instagram-${slug}-credentials.json`);
  const saved = existsSync(path) ? JSON.parse(readFileSync(path, "utf-8")) : undefined;
  return { code, out: out.join("\n"), err: err.join("\n"), calls: ff.calls, path, saved };
}

const assigned = (accounts: Array<{ id: string; username?: string }>): Route => (u) =>
  u.pathname === "/v27.0/me/assigned_instagram_accounts" ? { body: { data: accounts } } : undefined;
const one = assigned([{ id: FAKE_USER_ID, username: FAKE_USERNAME }]);
const two = assigned([
  { id: FAKE_USER_ID, username: FAKE_USERNAME },
  { id: FAKE_USER_ID_2, username: FAKE_USERNAME_2 },
]);

test("one assigned account: validates via assigned_instagram_accounts, writes 0600, prints only username and expiry", async () => {
  const r = await run(`${FAKE_TOKEN}\n`, one);
  assert.equal(r.code, 0);
  assert.equal(r.out, `Saved Instagram token for ${FAKE_USERNAME}, no known expiry.`);
  assert.equal(r.err, "");
  assert.ok(!r.out.includes(FAKE_TOKEN));

  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].method, "GET");
  assert.equal(r.calls[0].url.host, "graph.facebook.com");
  assert.equal(r.calls[0].url.pathname, "/v27.0/me/assigned_instagram_accounts");
  assert.equal(r.calls[0].url.searchParams.get("fields"), "id,username");
  assert.equal(r.calls[0].url.searchParams.get("access_token"), FAKE_TOKEN);

  assert.equal(statSync(r.path).mode & 0o777, 0o600);
  assert.deepEqual(r.saved, {
    access_token: FAKE_TOKEN,
    obtained_at: "2026-06-15T12:00:00.000Z",
    expires_at: null,
    user_id: FAKE_USER_ID,
    username: FAKE_USERNAME,
  });
});

test("several accounts without --account: refuses, lists usernames, writes nothing", async () => {
  const r = await run(FAKE_TOKEN, two);
  assert.equal(r.code, 1);
  assert.match(r.err, new RegExp(`2 Instagram accounts \\(${FAKE_USERNAME}, ${FAKE_USERNAME_2}\\)`));
  assert.match(r.err, /--account <username-or-id>/);
  assert.equal(r.saved, undefined);
});

test("several accounts with --account picks by username (with or without @) or by id", async () => {
  for (const account of [FAKE_USERNAME_2, `@${FAKE_USERNAME_2.toUpperCase()}`, FAKE_USER_ID_2]) {
    const r = await run(FAKE_TOKEN, two, { account });
    assert.equal(r.code, 0, r.err);
    assert.equal(r.saved.user_id, FAKE_USER_ID_2);
    assert.equal(r.saved.username, FAKE_USERNAME_2);
  }
});

test("--account that matches nothing is refused and lists the accounts", async () => {
  const r = await run(FAKE_TOKEN, two, { account: "someone_else" });
  assert.equal(r.code, 1);
  assert.match(r.err, /No assigned Instagram account matches "someone_else"/);
  assert.match(r.err, new RegExp(FAKE_USERNAME_2));
  assert.equal(r.saved, undefined);
});

test("no assigned account: clear error, nothing written", async () => {
  const r = await run(FAKE_TOKEN, assigned([]));
  assert.equal(r.code, 1);
  assert.match(r.err, /No Instagram professional account is assigned to this token/);
  assert.match(r.err, /Unified login configuration/);
  assert.equal(r.saved, undefined);
});

test("--expires-at is stored as ISO and printed; a past date is refused", async () => {
  const dated = await run(FAKE_TOKEN, one, { expiresAt: "2026-08-14" });
  assert.equal(dated.code, 0);
  assert.equal(dated.saved.expires_at, "2026-08-14T23:59:59.000Z", "a date means the end of that day, UTC");
  assert.equal(dated.out, `Saved Instagram token for ${FAKE_USERNAME}, expires 2026-08-14T23:59:59.000Z.`);

  const today = await run(FAKE_TOKEN, one, { expiresAt: "2026-06-15" });
  assert.equal(today.code, 0, today.err);
  assert.equal(today.saved.expires_at, "2026-06-15T23:59:59.000Z");

  const yesterday = await run(FAKE_TOKEN, one, { expiresAt: "2026-06-14" });
  assert.equal(yesterday.code, 1);
  assert.match(yesterday.err, /already past/);

  const withTime = await run(FAKE_TOKEN, one, { expiresAt: "2026-08-14T09:00:00-04:00" });
  assert.equal(withTime.saved.expires_at, "2026-08-14T13:00:00.000Z");

  const blank = await run(FAKE_TOKEN, one, { expiresAt: "  " });
  assert.equal(blank.saved.expires_at, null);

  const past = await run(FAKE_TOKEN, one, { expiresAt: "2026-06-01" });
  assert.equal(past.code, 1);
  assert.match(past.err, /already past/);
  assert.equal(past.calls.length, 0);
  assert.equal(past.saved, undefined);

  const junk = await run(FAKE_TOKEN, one, { expiresAt: "next year" });
  assert.equal(junk.code, 1);
  assert.match(junk.err, /--expires-at must be/);
});

test("an invalid token is refused without writing, and never printed even when Meta echoes it", async () => {
  const r = await run(FAKE_TOKEN, () => ({
    status: 400,
    body: { error: { message: `Invalid OAuth access token - Cannot parse access token ${FAKE_TOKEN}`, code: 190 } },
  }));
  assert.equal(r.code, 1);
  assert.match(r.err, /save-token failed: .*Cannot parse access token \[redacted\]/);
  assert.match(r.err, /invalid or expired/);
  assert.ok(!r.err.includes(FAKE_TOKEN));
  assert.ok(!r.out.includes(FAKE_TOKEN));
  assert.equal(r.saved, undefined);
});

test("empty input and embedded whitespace are refused without calling the API", async () => {
  const empty = await run("  \n", one);
  assert.equal(empty.code, 1);
  assert.match(empty.err, /No token on stdin/);
  assert.equal(empty.calls.length, 0);

  const twoWords = await run(`${FAKE_TOKEN} ${FAKE_TOKEN}`, one);
  assert.equal(twoWords.code, 1);
  assert.match(twoWords.err, /whitespace/);
  assert.ok(!twoWords.err.includes(FAKE_TOKEN));
  assert.equal(twoWords.calls.length, 0);
});

test("a malformed slug is refused before calling the API", async () => {
  const r = await run(FAKE_TOKEN, one, { slug: "../escape" });
  assert.equal(r.code, 1);
  assert.match(r.err, /Invalid slug/);
  assert.equal(r.calls.length, 0);
});
