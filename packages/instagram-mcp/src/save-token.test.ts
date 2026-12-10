import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { runSaveToken } from "./save-token.js";
import { FAKE_TOKEN, FAKE_USER_ID, FAKE_USERNAME, fakeFetch, Route } from "./testing.js";

const root = mkdtempSync(join(tmpdir(), "instagram-mcp-save-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const NOW = new Date("2026-06-15T12:00:00Z");

async function run(stdinText: string, route: Route, slug = "test") {
  const dir = join(root, `s${n++}`);
  const ff = fakeFetch(route);
  const out: string[] = [];
  const err: string[] = [];
  const code = await runSaveToken(
    { slug, tokenDir: dir, apiVersion: "v27.0", fetch: ff.fetch, now: () => NOW },
    { stdin: Readable.from([Buffer.from(stdinText)]), out: (l) => out.push(l), err: (l) => err.push(l) }
  );
  return { code, out: out.join("\n"), err: err.join("\n"), calls: ff.calls, path: join(dir, `instagram-${slug}-credentials.json`) };
}

const meOk: Route = (u) => (u.pathname === "/v27.0/me" ? { body: { user_id: FAKE_USER_ID, username: FAKE_USERNAME } } : undefined);

test("save-token validates via /me, writes a 0600 file, and prints only username and expiry", async () => {
  const r = await run(`${FAKE_TOKEN}\n`, meOk);
  assert.equal(r.code, 0);
  assert.equal(r.out, `Saved Instagram token for ${FAKE_USERNAME}, expires 2026-08-14.`);
  assert.equal(r.err, "");
  assert.ok(!r.out.includes(FAKE_TOKEN));

  assert.equal(r.calls.length, 1);
  assert.equal(r.calls[0].method, "GET");
  assert.equal(r.calls[0].url.host, "graph.instagram.com");
  assert.equal(r.calls[0].url.searchParams.get("fields"), "user_id,username");
  assert.equal(r.calls[0].url.searchParams.get("access_token"), FAKE_TOKEN);

  assert.equal(statSync(r.path).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(r.path, "utf-8")), {
    access_token: FAKE_TOKEN,
    obtained_at: "2026-06-15T12:00:00.000Z",
    expires_at: "2026-08-14T12:00:00.000Z",
    user_id: FAKE_USER_ID,
    username: FAKE_USERNAME,
  });
});

test("save-token rejects an invalid token without writing, and never prints it even when Meta echoes it", async () => {
  const r = await run(FAKE_TOKEN, () => ({
    status: 400,
    body: { error: { message: `Invalid OAuth access token - Cannot parse access token ${FAKE_TOKEN}`, code: 190 } },
  }));
  assert.equal(r.code, 1);
  assert.match(r.err, /save-token failed: .*Cannot parse access token \[redacted\]/);
  assert.ok(!r.err.includes(FAKE_TOKEN));
  assert.ok(!r.out.includes(FAKE_TOKEN));
  assert.equal(existsSync(r.path), false);
});

test("save-token refuses empty input and input with embedded whitespace without calling the API", async () => {
  const empty = await run("  \n", meOk);
  assert.equal(empty.code, 1);
  assert.match(empty.err, /No token on stdin/);
  assert.equal(empty.calls.length, 0);

  const twoWords = await run(`${FAKE_TOKEN} ${FAKE_TOKEN}`, meOk);
  assert.equal(twoWords.code, 1);
  assert.match(twoWords.err, /whitespace/);
  assert.ok(!twoWords.err.includes(FAKE_TOKEN));
  assert.equal(twoWords.calls.length, 0);
});

test("save-token rejects a malformed slug before calling the API", async () => {
  const r = await run(FAKE_TOKEN, meOk, "../escape");
  assert.equal(r.code, 1);
  assert.match(r.err, /Invalid slug/);
  assert.equal(r.calls.length, 0);
  assert.equal(existsSync(r.path), false);
});
