import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./server.js";
import { credentialsPath, writeCredentialsAtomic } from "./credentials.js";
import { FAKE_TOKEN, FAKE_USER_ID, FAKE_USER_ID_2, FAKE_USERNAME, FAKE_USERNAME_2, fakeFetch, RecordedCall, Route } from "./testing.js";

// Drives every tool through an MCP client against a fake fetch, checking the
// exact requests each tool builds and that the token never reaches output.

const root = mkdtempSync(join(tmpdir(), "instagram-mcp-server-"));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;

const NOW = new Date("2026-06-25T15:00:00Z"); // Thursday
const DAY = 86_400_000;
const allCalls: RecordedCall[] = [];
const allOutputs: string[] = [];

// expiresInDays: undefined gives 59 days; null gives no known expiry.
function tokenDir(withCreds: boolean, opts: { userId?: boolean; expiresInDays?: number | null } = {}): string {
  const dir = join(root, `t${n++}`);
  if (withCreds) {
    const days = opts.expiresInDays === undefined ? 59 : opts.expiresInDays;
    writeCredentialsAtomic(credentialsPath(dir, "test"), {
      access_token: FAKE_TOKEN,
      obtained_at: new Date(NOW.getTime() - DAY).toISOString(),
      expires_at: days === null ? null : new Date(NOW.getTime() + days * DAY).toISOString(),
      ...(opts.userId === false ? {} : { user_id: FAKE_USER_ID }),
      username: FAKE_USERNAME,
    });
  }
  return dir;
}

// Each tool call clears the recorded requests first, so `calls` holds only
// that call's requests; every request and output is also kept for the
// whole-file checks at the end.
async function harness(route: Route, dir = tokenDir(true)) {
  const ff = fakeFetch(route);
  const server = createServer({ slug: "test", tokenDir: dir, apiVersion: "v27.0", fetch: ff.fetch, now: () => NOW });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(ct);
  return {
    async call(name: string, args: Record<string, unknown> = {}) {
      ff.calls.length = 0;
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }>; isError?: boolean };
      const text = res.content.map((c) => c.text ?? "").join("\n");
      allOutputs.push(text);
      allCalls.push(...ff.calls);
      let json: any;
      try {
        json = JSON.parse(text);
      } catch {
        json = undefined;
      }
      return { text, json, calls: [...ff.calls], isError: res.isError === true };
    },
    close: () => client.close(),
  };
}

const p = (c: RecordedCall, k: string) => c.url.searchParams.get(k);

test("tools are all registered and the server starts without credentials", async () => {
  const h = await harness(() => undefined, tokenDir(false));
  const { text, calls } = await h.call("instagram_account");
  assert.match(text, /Credentials file not found/);
  assert.match(text, /save-token --slug test/);
  assert.equal(calls.length, 0);
  await h.close();
});

test("instagram_account reads the recorded account id, not /me, and adds token expiry", async () => {
  const h = await harness((u) =>
    u.pathname === `/v27.0/${FAKE_USER_ID}` ? { body: { id: FAKE_USER_ID, username: FAKE_USERNAME, followers_count: 321 } } : undefined
  );
  const { json, calls } = await h.call("instagram_account");
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.pathname, `/v27.0/${FAKE_USER_ID}`);
  assert.equal(p(calls[0], "fields"), "id,username,followers_count,media_count");
  assert.deepEqual(Object.keys(json).sort(), ["followers_count", "tokenDaysRemaining", "tokenExpiresAt", "user_id", "username"]);
  assert.equal(json.followers_count, 321);
  assert.equal(json.tokenDaysRemaining, 59);
  await h.close();
});

test("instagram_recent_media builds fields/limit/since/until, follows paging and truncates captions", async () => {
  const long = "x".repeat(250);
  const h = await harness((u) => {
    if (u.pathname !== `/v27.0/${FAKE_USER_ID}/media`) return undefined;
    if (!u.searchParams.get("after")) {
      return {
        body: {
          data: [
            { id: "18000000000000001", caption: long, media_type: "IMAGE", media_product_type: "FEED", permalink: "https://www.instagram.com/p/AAA/", timestamp: "2026-06-20T10:00:00+0000" },
          ],
          paging: { next: `https://graph.facebook.com/v27.0/${FAKE_USER_ID}/media?after=CUR&limit=2` },
        },
      };
    }
    return { body: { data: [{ id: "18000000000000002", media_type: "VIDEO", timestamp: "2026-06-19T10:00:00+0000" }] } };
  });
  const { json, calls } = await h.call("instagram_recent_media", { since: "2026-06-01", until: "2026-06-21", limit: 2 });
  assert.equal(calls.length, 2);
  assert.equal(p(calls[0], "fields"), "id,media_type,media_product_type,permalink,timestamp,caption");
  assert.equal(p(calls[0], "limit"), "2");
  assert.equal(p(calls[0], "since"), String(Date.parse("2026-06-01T00:00:00Z") / 1000));
  assert.equal(p(calls[0], "until"), String(Date.parse("2026-06-21T23:59:59Z") / 1000));
  assert.equal(p(calls[1], "after"), "CUR");
  assert.equal(json.count, 2);
  assert.equal(json.media[0].caption.length, 201);
  assert.ok(json.media[0].caption.endsWith("…"));
  assert.equal(json.media[1].permalink, undefined);
  await h.close();
});

test("instagram_recent_media without captions does not request them, and defaults limit to 10", async () => {
  const h = await harness((u) => (u.pathname.endsWith("/media") ? { body: { data: [{ id: "1", caption: "hi" }] } } : undefined));
  const { json, calls } = await h.call("instagram_recent_media", { include_caption: false });
  assert.equal(p(calls[0], "fields"), "id,media_type,media_product_type,permalink,timestamp");
  assert.equal(p(calls[0], "limit"), "10");
  assert.equal(p(calls[0], "since"), null);
  assert.equal(json.media[0].caption, undefined);
  await h.close();
});

const assignedRoute = (accounts: Array<{ id: string; username?: string }>): Route => (u) => {
  if (u.pathname === "/v27.0/me/assigned_instagram_accounts") return { body: { data: accounts } };
  if (u.pathname.endsWith("/media")) return { body: { data: [] } };
  return undefined;
};

test("without a recorded id, the only assigned account is looked up and used", async () => {
  const h = await harness(assignedRoute([{ id: FAKE_USER_ID, username: FAKE_USERNAME }]), tokenDir(true, { userId: false }));
  const { calls, isError } = await h.call("instagram_recent_media");
  assert.equal(isError, false);
  assert.deepEqual(calls.map((c) => c.url.pathname), ["/v27.0/me/assigned_instagram_accounts", `/v27.0/${FAKE_USER_ID}/media`]);
  assert.equal(p(calls[0], "fields"), "id,username");
  await h.close();
});

test("without a recorded id, several assigned accounts is an error naming them and --account", async () => {
  const h = await harness(
    assignedRoute([
      { id: FAKE_USER_ID, username: FAKE_USERNAME },
      { id: FAKE_USER_ID_2, username: FAKE_USERNAME_2 },
    ]),
    tokenDir(true, { userId: false })
  );
  const { json, calls, isError } = await h.call("instagram_recent_media");
  assert.equal(isError, true);
  assert.match(json.error, new RegExp(`${FAKE_USERNAME}, ${FAKE_USERNAME_2}`));
  assert.match(json.error, /save-token .* --account <username-or-id>/);
  assert.equal(calls.length, 1);
  await h.close();
});

test("without a recorded id, no assigned account is a clear error", async () => {
  const h = await harness(assignedRoute([]), tokenDir(true, { userId: false }));
  const { json, calls, isError } = await h.call("instagram_account");
  assert.equal(isError, true);
  assert.match(json.error, /No Instagram professional account is assigned/);
  assert.equal(calls.length, 1);
  await h.close();
});

test("no known expiry: tokenExpiresAt is null and nothing warns", async () => {
  const h = await harness((u) => (u.pathname === `/v27.0/${FAKE_USER_ID}` ? { body: { id: FAKE_USER_ID } } : undefined), tokenDir(true, { expiresInDays: null }));
  const { json } = await h.call("instagram_account");
  assert.equal(json.tokenExpiresAt, null);
  assert.equal(json.tokenDaysRemaining, undefined);
  assert.equal(json.warnings, undefined);
  await h.close();
});

test("under 14 days to expiry: tools still work and carry a warning", async () => {
  const h = await harness((u) => (u.pathname.endsWith("/media") ? { body: { data: [] } } : undefined), tokenDir(true, { expiresInDays: 5 }));
  const { json, isError } = await h.call("instagram_recent_media");
  assert.equal(isError, false);
  assert.equal(json.warnings.length, 1);
  assert.match(json.warnings[0], /5 days left/);
  await h.close();
});

test("past the recorded expiry: an actionable error and no API call", async () => {
  const h = await harness(() => ({ body: {} }), tokenDir(true, { expiresInDays: -1 }));
  const { json, calls, isError } = await h.call("instagram_weekly_metrics", { startMonday: "2026-06-15" });
  assert.equal(isError, true);
  assert.match(json.error, /has passed/);
  assert.match(json.error, /save-token/);
  assert.equal(calls.length, 0);
  await h.close();
});

test("instagram_stories requests /stories and surfaces Meta's rejection clearly", async () => {
  const ok = await harness((u) =>
    u.pathname === `/v27.0/${FAKE_USER_ID}/stories` ? { body: { data: [{ id: "1", media_type: "IMAGE", timestamp: "t" }] } } : undefined
  );
  const r1 = await ok.call("instagram_stories");
  assert.equal(p(r1.calls[0], "fields"), "id,media_type,media_product_type,permalink,timestamp");
  assert.equal(r1.json.count, 1);
  await ok.close();

  const rejected = await harness(() => ({
    status: 400,
    body: { error: { message: "(#100) Tried accessing nonexisting field (stories)", type: "IGApiException", code: 100 } },
  }));
  const r2 = await rejected.call("instagram_stories");
  assert.match(r2.json.error, /Tried accessing nonexisting field \(stories\)/);
  await rejected.close();
});

test("instagram_media_insights picks default metrics from media_product_type", async () => {
  for (const [type, expected] of [
    ["STORY", "views,reach,replies,shares,total_interactions"],
    ["REELS", "views,reach,likes,comments,shares,saved,total_interactions"],
    [undefined, "views,reach,likes,comments,shares,saved,total_interactions"],
  ] as const) {
    const h = await harness((u) => {
      if (u.pathname === "/v27.0/18000000000000001") return { body: type ? { media_product_type: type, id: "18000000000000001" } : { id: "18000000000000001" } };
      if (u.pathname === "/v27.0/18000000000000001/insights") return { body: { data: [{ name: "views", values: [{ value: 77 }] }] } };
      return undefined;
    });
    const { json, calls } = await h.call("instagram_media_insights", { media_id: "18000000000000001" });
    assert.equal(p(calls[0], "fields"), "media_type,media_product_type");
    assert.equal(p(calls[1], "metric"), expected);
    assert.equal(json.totals.views, 77);
    await h.close();
  }
});

test("instagram_media_insights with explicit metrics skips the lookup; impressions and bad ids are refused", async () => {
  const h = await harness((u) => (u.pathname.endsWith("/insights") ? { body: { data: [] } } : undefined));
  const r1 = await h.call("instagram_media_insights", { media_id: "18000000000000001", metrics: ["ig_reels_avg_watch_time", "reach"] });
  assert.equal(r1.calls.length, 1);
  assert.equal(p(r1.calls[0], "metric"), "ig_reels_avg_watch_time,reach");
  const r2 = await h.call("instagram_media_insights", { media_id: "18000000000000001", metrics: ["impressions"] });
  assert.match(r2.text, /deprecated/);
  assert.equal(r2.calls.length, 0);
  const r3 = await h.call("instagram_media_insights", { media_id: "../me" });
  assert.match(r3.text, /numeric/);
  assert.equal(r3.calls.length, 0);
  await h.close();
});

test("instagram_media_insights adds a hint to an unsupported-metric error", async () => {
  const h = await harness(() => ({
    status: 400,
    body: { error: { message: "(#100) The Media Insights API does not support the replies metric for this media product type.", code: 100 } },
  }));
  const { json } = await h.call("instagram_media_insights", { media_id: "18000000000000001", metrics: ["replies"] });
  assert.match(json.error, /does not support the replies metric/);
  assert.match(json.error, /Hint: A metric, breakdown/);
  await h.close();
});

test("instagram_account_insights passes every parameter through", async () => {
  const h = await harness((u) =>
    u.pathname === `/v27.0/${FAKE_USER_ID}/insights`
      ? { body: { data: [{ name: "reach", total_value: { value: 500 } }] } }
      : undefined
  );
  const { json, calls } = await h.call("instagram_account_insights", {
    metrics: ["reach", "views"],
    metric_type: "total_value",
    since: "2026-06-01",
    until: "2026-06-07",
    breakdown: "media_product_type",
  });
  const c = calls[0];
  assert.equal(p(c, "metric"), "reach,views");
  assert.equal(p(c, "period"), "day");
  assert.equal(p(c, "metric_type"), "total_value");
  assert.equal(p(c, "since"), String(Date.parse("2026-06-01T00:00:00Z") / 1000));
  assert.equal(p(c, "until"), String(Date.parse("2026-06-07T23:59:59Z") / 1000));
  assert.equal(p(c, "breakdown"), "media_product_type");
  assert.equal(p(c, "timeframe"), null);
  assert.deepEqual(json.totals, { reach: 500, views: null });
  assert.deepEqual(json.noDataFor, ["views"]);
  await h.close();
});

test("instagram_account_insights refuses impressions before any call", async () => {
  const h = await harness(() => undefined);
  const { text, calls } = await h.call("instagram_account_insights", { metrics: ["impressions"] });
  assert.match(text, /deprecated/);
  assert.equal(calls.length, 0);
  await h.close();
});

test("instagram_weekly_metrics sends two total_value requests over the week and splits follows", async () => {
  const h = await harness((u) => {
    if (u.pathname !== `/v27.0/${FAKE_USER_ID}/insights`) return undefined;
    if (u.searchParams.get("breakdown") === "follow_type") {
      return {
        body: {
          data: [
            {
              name: "follows_and_unfollows",
              total_value: {
                breakdowns: [
                  {
                    dimension_keys: ["follow_type"],
                    results: [
                      { dimension_values: ["FOLLOWER"], value: 9 },
                      { dimension_values: ["NON_FOLLOWER"], value: 4 },
                    ],
                  },
                ],
              },
            },
          ],
        },
      };
    }
    return {
      body: {
        data: [
          { name: "views", total_value: { value: 1000 } },
          { name: "likes", total_value: { value: 50 } },
          { name: "total_interactions", total_value: { value: 70 } },
        ],
      },
    };
  });
  const { json, calls } = await h.call("instagram_weekly_metrics", { startMonday: "2026-06-15" });
  assert.equal(calls.length, 2);
  const since = String(Date.parse("2026-06-15T00:00:00Z") / 1000);
  const until = String(Date.parse("2026-06-21T23:59:59Z") / 1000);
  for (const c of calls) {
    assert.equal(p(c, "period"), "day");
    assert.equal(p(c, "metric_type"), "total_value");
    assert.equal(p(c, "since"), since);
    assert.equal(p(c, "until"), until);
  }
  assert.equal(p(calls[0], "metric"), "views,total_interactions,likes,comments,shares,saves");
  assert.equal(p(calls[0], "breakdown"), null);
  assert.equal(p(calls[1], "metric"), "follows_and_unfollows");
  assert.equal(p(calls[1], "breakdown"), "follow_type");

  assert.equal(json.endDate, "2026-06-21");
  assert.deepEqual(json.totals, { views: 1000, total_interactions: 70, likes: 50, comments: null, shares: null, saves: null });
  assert.deepEqual(json.follows, { follows: 9, unfollows: 4, net: 5 });
  assert.ok(!("reach" in json.totals) && !("accounts_engaged" in json.totals));
  assert.ok(!json.notes.some((x: string) => /lag/.test(x)), "a range ending 4 days ago should carry no lag note");
  await h.close();
});

test("instagram_weekly_metrics notes lag for a recent end, partial weeks, and missing follows", async () => {
  const h = await harness((u) => (u.pathname.endsWith("/insights") ? { body: { data: [] } } : undefined));
  const { json } = await h.call("instagram_weekly_metrics", { startMonday: "2026-06-22" });
  assert.equal(json.endDate, "2026-06-24");
  assert.equal(json.follows, null);
  assert.ok(json.notes.some((x: string) => /lag up to 48 hours/.test(x)));
  assert.ok(json.notes.some((x: string) => /3 of 7 days/.test(x)));
  assert.ok(json.notes.some((x: string) => /under 100 followers/.test(x)));
  await h.close();
});

test("instagram_weekly_metrics rejects a non-Monday before any call", async () => {
  const h = await harness(() => undefined);
  const { text, calls } = await h.call("instagram_weekly_metrics", { startMonday: "2026-06-16" });
  assert.match(text, /not a Monday/);
  assert.equal(calls.length, 0);
  await h.close();
});

test("a Meta error that echoes the token is redacted in tool output", async () => {
  const h = await harness(() => ({ status: 400, body: { error: { message: `Bad token ${FAKE_TOKEN}`, code: 190 } } }));
  for (const tool of ["instagram_account", "instagram_recent_media", "instagram_stories", "instagram_weekly_metrics"]) {
    const args = tool === "instagram_weekly_metrics" ? { startMonday: "2026-06-15" } : {};
    const { text } = await h.call(tool, args);
    assert.match(text, /\[redacted\]/);
    assert.ok(!text.includes(FAKE_TOKEN), `${tool} leaked the token`);
  }
  await h.close();
});

test("errors are flagged isError; successes are not", async () => {
  const h = await harness((u) => (u.pathname === `/v27.0/${FAKE_USER_ID}` ? { body: { username: FAKE_USERNAME } } : undefined));
  const ok = await h.call("instagram_account");
  assert.equal(ok.isError, false);
  const bad = await h.call("instagram_weekly_metrics", { startMonday: "2026-06-16" });
  assert.equal(bad.isError, true);
  await h.close();
});

test("a successful response that echoes the token comes back redacted", async () => {
  const h = await harness((u) => {
    if (u.pathname === `/v27.0/${FAKE_USER_ID}`) return { body: { id: FAKE_USER_ID, username: `user_${FAKE_TOKEN}` } };
    if (u.pathname.endsWith("/media")) return { body: { data: [{ id: "1", caption: `see ${FAKE_TOKEN}`, permalink: `https://example.invalid/?t=${FAKE_TOKEN}` }] } };
    return undefined;
  });
  for (const tool of ["instagram_account", "instagram_recent_media"]) {
    const { text, isError } = await h.call(tool);
    assert.equal(isError, false);
    assert.match(text, /\[redacted\]/);
    assert.ok(!text.includes(FAKE_TOKEN), `${tool} leaked the token`);
  }
  await h.close();
});

test("instagram_account_insights drops paging, whose links embed the token", async () => {
  const h = await harness(() => ({
    body: {
      data: [{ name: "views", total_value: { value: 1 } }],
      paging: { previous: `https://graph.facebook.com/v27.0/x/insights?access_token=${FAKE_TOKEN}&since=1`, next: `https://graph.facebook.com/v27.0/x/insights?access_token=${FAKE_TOKEN}&until=2` },
    },
  }));
  const { json } = await h.call("instagram_account_insights", { metrics: ["views"] });
  assert.equal(json.paging, undefined);
  assert.equal(json.totals.views, 1);
  await h.close();
});

test("instagram_weekly_metrics keeps the sums when the follows request fails", async () => {
  const h = await harness((u) => {
    if (!u.pathname.endsWith("/insights")) return undefined;
    if (u.searchParams.get("breakdown") === "follow_type") {
      return { status: 400, body: { error: { message: `(#100) Incompatible breakdown for token ${FAKE_TOKEN}`, code: 100 } } };
    }
    return { body: { data: [{ name: "views", total_value: { value: 1000 } }] } };
  });
  const { json, isError, text } = await h.call("instagram_weekly_metrics", { startMonday: "2026-06-15" });
  assert.equal(isError, false);
  assert.equal(json.totals.views, 1000);
  assert.equal(json.follows, null);
  assert.ok(json.notes.some((x: string) => /follows_and_unfollows request failed.*Incompatible breakdown/.test(x)));
  assert.ok(!json.notes.some((x: string) => /under 100 followers/.test(x)));
  assert.ok(!text.includes(FAKE_TOKEN));
  await h.close();
});

test("caption truncation never splits a surrogate pair", async () => {
  const caption = `${"a".repeat(199)}😀b`;
  const h = await harness((u) => (u.pathname.endsWith("/media") ? { body: { data: [{ id: "1", caption }] } } : undefined));
  const { json } = await h.call("instagram_recent_media");
  assert.equal(json.media[0].caption, `${"a".repeat(199)}😀…`);
  await h.close();
});

test("every request any tool made was a GET to graph.facebook.com, and no output held the token", () => {
  assert.ok(allCalls.length > 15, `expected the tests above to have made requests, got ${allCalls.length}`);
  for (const c of allCalls) {
    assert.equal(c.method, "GET");
    assert.equal(c.url.protocol, "https:");
    assert.equal(c.url.host, "graph.facebook.com");
    assert.equal(c.redirect, "error");
    assert.equal(c.hasSignal, true);
  }
  assert.ok(allOutputs.length > 15);
  for (const o of allOutputs) assert.ok(!o.includes(FAKE_TOKEN));
});
