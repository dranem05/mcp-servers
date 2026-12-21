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
const allCalls: Array<RecordedCall & { tool: string }> = [];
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
// whole-file checks at the end. Waits between container status checks are
// instant: sleep advances a fake clock and is recorded in `sleeps`. A test
// can pass its own clock and advance it in a route to simulate a slow
// request.
async function harness(
  route: Route,
  dir = tokenDir(true),
  opts: { sleep?: (ms: number) => Promise<void>; clock?: { now: number } } = {}
) {
  const ff = fakeFetch(route);
  const clock = opts.clock ?? { now: 0 };
  const sleeps: number[] = [];
  const server = createServer({
    slug: "test",
    tokenDir: dir,
    apiVersion: "v27.0",
    fetch: ff.fetch,
    now: () => NOW,
    clock: () => clock.now,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.now += ms;
      if (opts.sleep) await opts.sleep(ms);
    },
  });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(ct);
  const finish = (name: string, res: { content: Array<{ text?: string }>; isError?: boolean }) => {
    const text = res.content.map((c) => c.text ?? "").join("\n");
    allOutputs.push(text);
    allCalls.push(...ff.calls.map((c) => ({ ...c, tool: name })));
    let json: any;
    try {
      json = JSON.parse(text);
    } catch {
      json = undefined;
    }
    return { text, json, calls: [...ff.calls], sleeps: [...sleeps], isError: res.isError === true };
  };
  return {
    client,
    async call(name: string, args: Record<string, unknown> = {}) {
      ff.calls.length = 0;
      sleeps.length = 0;
      const res = (await client.callTool({ name, arguments: args })) as { content: Array<{ text?: string }>; isError?: boolean };
      return finish(name, res);
    },
    // A call the client cancels with `signal`. The SDK drops the server's
    // reply to a canceled request, so this resolves once the server has had
    // time to finish, with the requests the call made.
    async canceled(name: string, args: Record<string, unknown>, signal: AbortSignal) {
      ff.calls.length = 0;
      sleeps.length = 0;
      await assert.rejects(client.callTool({ name, arguments: args }, undefined, { signal }));
      for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
      allCalls.push(...ff.calls.map((c) => ({ ...c, tool: name })));
      return { calls: [...ff.calls] };
    },
    // Calls a tool's handler directly with a given cancel signal, to read the
    // result the SDK would drop for a canceled request.
    async direct(name: string, args: Record<string, unknown>, signal: AbortSignal) {
      ff.calls.length = 0;
      sleeps.length = 0;
      const res = await (server as any)._registeredTools[name].handler(args, { signal });
      return finish(name, res);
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
  assert.match(json.error, /save-token .* --account <username-or-id> --expires-at <new expiry date>/);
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
  assert.match(json.warnings[0], /save-token --slug test --token-dir \S+ --expires-at <new expiry date>/);
  await h.close();
});

test("past the recorded expiry: an actionable error and no API call", async () => {
  const h = await harness(() => ({ body: {} }), tokenDir(true, { expiresInDays: -1 }));
  const { json, calls, isError } = await h.call("instagram_weekly_metrics", { startMonday: "2026-06-15" });
  assert.equal(isError, true);
  assert.match(json.error, /has passed/);
  assert.match(json.error, /save-token --slug test --token-dir \S+ --expires-at <new expiry date>/);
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
    assert.equal(p(calls[0], "fields"), "media_type,media_product_type,owner");
    assert.equal(p(calls[1], "metric"), expected);
    assert.equal(json.totals.views, 77);
    await h.close();
  }
});

const mediaRoute = (media: Record<string, unknown>): Route => (u) => {
  if (u.pathname === "/v27.0/me/assigned_instagram_accounts") return { body: { data: [{ id: FAKE_USER_ID, username: FAKE_USERNAME }, { id: FAKE_USER_ID_2, username: FAKE_USERNAME_2 }] } };
  if (u.pathname === "/v27.0/18000000000000001") return { body: { id: "18000000000000001", ...media } };
  if (u.pathname === "/v27.0/18000000000000001/insights") return { body: { data: [{ name: "reach", values: [{ value: 5 }] }] } };
  return undefined;
};

test("instagram_media_insights reads media owned by the recorded account, with no ownership warning", async () => {
  const h = await harness(mediaRoute({ media_product_type: "FEED", owner: { id: FAKE_USER_ID } }));
  const { json, calls, isError } = await h.call("instagram_media_insights", { media_id: "18000000000000001", metrics: ["reach"] });
  assert.equal(isError, false);
  assert.deepEqual(calls.map((c) => c.url.pathname), ["/v27.0/18000000000000001", "/v27.0/18000000000000001/insights"]);
  assert.equal(json.totals.reach, 5);
  assert.equal(json.warnings, undefined);
  await h.close();
});

test("instagram_media_insights refuses media owned by another account, before reading its insights", async () => {
  const h = await harness(mediaRoute({ media_product_type: "FEED", owner: { id: FAKE_USER_ID_2 } }));
  for (const args of [{}, { metrics: ["reach"] }]) {
    const { json, calls, isError } = await h.call("instagram_media_insights", { media_id: "18000000000000001", ...args });
    assert.equal(isError, true);
    assert.match(json.error, new RegExp(`belongs to Instagram account id ${FAKE_USER_ID_2}, not the account this server reads \\(id ${FAKE_USER_ID}`));
    assert.deepEqual(calls.map((c) => c.url.pathname), ["/v27.0/18000000000000001"]);
  }
  await h.close();
});

test("instagram_media_insights warns when Meta returns no owner", async () => {
  const h = await harness(mediaRoute({ media_product_type: "FEED" }));
  const { json, isError } = await h.call("instagram_media_insights", { media_id: "18000000000000001", metrics: ["reach"] });
  assert.equal(isError, false);
  assert.equal(json.totals.reach, 5);
  assert.ok(json.warnings.some((w: string) => /did not return the owner of media 18000000000000001/.test(w)));
  await h.close();
});

test("instagram_media_insights without a recorded id resolves the account like the other tools", async () => {
  const several = await harness(mediaRoute({ owner: { id: FAKE_USER_ID } }), tokenDir(true, { userId: false }));
  const r1 = await several.call("instagram_media_insights", { media_id: "18000000000000001" });
  assert.equal(r1.isError, true);
  assert.match(r1.json.error, /can read 2 Instagram accounts/);
  assert.deepEqual(r1.calls.map((c) => c.url.pathname), ["/v27.0/me/assigned_instagram_accounts"]);
  await several.close();

  const single = await harness((u, c) => {
    if (u.pathname === "/v27.0/me/assigned_instagram_accounts") return { body: { data: [{ id: FAKE_USER_ID_2, username: FAKE_USERNAME_2 }] } };
    return mediaRoute({ owner: { id: FAKE_USER_ID } })(u, c);
  }, tokenDir(true, { userId: false }));
  const r2 = await single.call("instagram_media_insights", { media_id: "18000000000000001" });
  assert.equal(r2.isError, true);
  assert.match(r2.json.error, new RegExp(`not the account this server reads \\(id ${FAKE_USER_ID_2}`));
  await single.close();
});

test("instagram_media_insights with explicit metrics uses them as given; impressions and bad ids are refused", async () => {
  const h = await harness(mediaRoute({ media_product_type: "REELS", owner: { id: FAKE_USER_ID } }));
  const r1 = await h.call("instagram_media_insights", { media_id: "18000000000000001", metrics: ["ig_reels_avg_watch_time", "reach"] });
  assert.equal(r1.calls.length, 2);
  assert.equal(p(r1.calls[1], "metric"), "ig_reels_avg_watch_time,reach");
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

test("Meta's 190 in a tool result carries the save-token command, with --expires-at only when an expiry is recorded", async () => {
  const route: Route = () => ({ status: 400, body: { error: { message: "Error validating access token", code: 190 } } });
  const dated = await harness(route, tokenDir(true, { expiresInDays: 59 }));
  const r1 = await dated.call("instagram_account");
  assert.match(r1.json.error, /Hint: The access token is invalid or expired/);
  assert.match(r1.json.error, /Then run: pbpaste \| instagram-mcp save-token --slug test --token-dir \S+ --expires-at <new expiry date>/);
  assert.match(r1.json.error, /Pass the new token's expiry as --expires-at/);
  await dated.close();

  const undated = await harness(route, tokenDir(true, { expiresInDays: null }));
  const r2 = await undated.call("instagram_account");
  assert.match(r2.json.error, /Then run: pbpaste \| instagram-mcp save-token --slug test --token-dir \S+$/);
  await undated.close();
});

test("code 100 on the recorded account id adds the no-longer-assigned hint; on a media id it does not", async () => {
  const route: Route = () => ({ status: 400, body: { error: { message: "Unsupported get request.", code: 100, error_subcode: 33 } } });
  const h = await harness(route);
  for (const tool of ["instagram_account", "instagram_recent_media", "instagram_stories"]) {
    const { json } = await h.call(tool);
    assert.match(json.error, new RegExp(`recorded account \\(id ${FAKE_USER_ID}\\) may no longer be assigned to this token`), tool);
    assert.match(json.error, /re-run save-token .*save-token --slug test/, tool);
  }
  const insights = await h.call("instagram_account_insights", { metrics: ["views"] });
  assert.match(insights.json.error, /may no longer be assigned/);
  const media = await h.call("instagram_media_insights", { media_id: "18000000000000001", metrics: ["reach"] });
  assert.doesNotMatch(media.json.error, /may no longer be assigned/);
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

// Publishing. The fake routes answer the container create, status, publish
// and details requests; every test counts the publish POSTs it caused.

const CONTAINER_ID = "17900000000000001";
const MEDIA_ID = "18000000000000099";
const IMAGE_URL = "https://example.com/photos/a.jpg";
const MEDIA_PATH = `/v27.0/${FAKE_USER_ID}/media`;
const PUBLISH_PATH = `/v27.0/${FAKE_USER_ID}/media_publish`;
const CONTAINER_PATH = `/v27.0/${CONTAINER_ID}`;
const MEDIA_ID_PATH = `/v27.0/${MEDIA_ID}`;

type Reply = { status?: number; body: unknown };

// statuses: the status_code returned by each successive check; the last one
// repeats. publish and details override those replies; a function reply
// may throw to simulate a network error.
function publishRoute(opts: {
  statuses?: Array<string | undefined>;
  create?: Reply;
  publish?: Reply | (() => Reply);
  details?: Reply;
} = {}): Route {
  const statuses = opts.statuses ?? ["FINISHED"];
  let checks = 0;
  return (u, c) => {
    if (c.method === "POST" && u.pathname === MEDIA_PATH) return opts.create ?? { body: { id: CONTAINER_ID } };
    if (c.method === "POST" && u.pathname === PUBLISH_PATH) {
      const r = opts.publish ?? { body: { id: MEDIA_ID } };
      return typeof r === "function" ? r() : r;
    }
    if (c.method === "GET" && u.pathname === CONTAINER_PATH) {
      const status = statuses[Math.min(checks++, statuses.length - 1)];
      return { body: status === undefined ? { id: CONTAINER_ID } : { status_code: status, id: CONTAINER_ID } };
    }
    if (c.method === "GET" && u.pathname === MEDIA_ID_PATH) {
      return (
        opts.details ?? {
          body: { id: MEDIA_ID, permalink: "https://www.instagram.com/p/AAA/", media_type: "IMAGE", timestamp: "2026-06-25T15:00:00+0000" },
        }
      );
    }
    return undefined;
  };
}

const publishPosts = (calls: RecordedCall[]) => calls.filter((c) => c.method === "POST" && c.url.pathname === PUBLISH_PATH);
const containerPosts = (calls: RecordedCall[]) => calls.filter((c) => c.method === "POST" && c.url.pathname === MEDIA_PATH);
const formKeys = (c: RecordedCall) => [...(c.form?.keys() ?? [])].sort();

test("instagram_publish_image creates one container, waits for FINISHED, publishes once and returns the post", async () => {
  const h = await harness(publishRoute());
  const { json, calls, isError, text } = await h.call("instagram_publish_image", { image_url: IMAGE_URL, caption: "Hello", alt_text: "A photo" });
  assert.equal(isError, false, text);
  assert.deepEqual(
    calls.map((c) => `${c.method} ${c.url.pathname}`),
    [`POST ${MEDIA_PATH}`, `GET ${CONTAINER_PATH}`, `POST ${PUBLISH_PATH}`, `GET ${MEDIA_ID_PATH}`]
  );
  const [create, status, publish, details] = calls;
  assert.equal(create.url.search, "");
  assert.equal(create.headers?.["content-type"], "application/x-www-form-urlencoded;charset=UTF-8");
  assert.deepEqual(formKeys(create), ["access_token", "alt_text", "caption", "image_url"]);
  assert.equal(create.form?.get("image_url"), IMAGE_URL);
  assert.equal(create.form?.get("caption"), "Hello");
  assert.equal(create.form?.get("alt_text"), "A photo");
  assert.equal(create.form?.get("access_token"), FAKE_TOKEN);
  assert.equal(p(status, "fields"), "status_code");
  assert.equal(publish.url.search, "");
  assert.deepEqual(formKeys(publish), ["access_token", "creation_id"]);
  assert.equal(publish.form?.get("creation_id"), CONTAINER_ID);
  assert.equal(p(details, "fields"), "id,permalink,media_type,timestamp");
  assert.deepEqual(json, {
    published: true,
    media_id: MEDIA_ID,
    container_id: CONTAINER_ID,
    permalink: "https://www.instagram.com/p/AAA/",
    media_type: "IMAGE",
    timestamp: "2026-06-25T15:00:00+0000",
  });
  await h.close();
});

test("a caption with newlines, emoji, &, =, #, + and a bullet arrives in the body unchanged", async () => {
  const caption = "Line one\nLine two 😀 & a=b #tag +plus 1+1\r\n• bullet %20 done";
  const h = await harness(publishRoute());
  const { calls, isError } = await h.call("instagram_publish_image", { image_url: IMAGE_URL, caption });
  assert.equal(isError, false);
  const [create] = containerPosts(calls);
  assert.equal(create.form?.get("caption"), caption);
  assert.deepEqual(Buffer.from(create.form!.get("caption")!, "utf8"), Buffer.from(caption, "utf8"));
  // The raw body is one form: the caption's & and = are encoded, not separators.
  assert.deepEqual(formKeys(create), ["access_token", "caption", "image_url"]);
  await h.close();
});

test("instagram_publish_story sends media_type=STORIES with no caption or alt text, and leaves out a missing permalink", async () => {
  const h = await harness(publishRoute({ details: { body: { id: MEDIA_ID, media_type: "IMAGE", timestamp: "2026-06-25T15:00:00+0000" } } }));
  const { json, calls, isError } = await h.call("instagram_publish_story", { image_url: IMAGE_URL });
  assert.equal(isError, false);
  const [create] = containerPosts(calls);
  assert.deepEqual(formKeys(create), ["access_token", "image_url", "media_type"]);
  assert.equal(create.form?.get("media_type"), "STORIES");
  assert.equal(publishPosts(calls).length, 1);
  assert.equal(json.media_id, MEDIA_ID);
  assert.equal("permalink" in json, false);
  await h.close();
});

test("an argument a publish tool does not define is refused before any request, dry_run included", async () => {
  const h = await harness(publishRoute());
  const cases: Array<[string, Record<string, unknown>, string[], RegExp]> = [
    ["instagram_publish_image", { image_url: IMAGE_URL, captions: "Hello" }, ["captions"], /image_url, caption, alt_text, dry_run/],
    ["instagram_publish_image", { image_url: IMAGE_URL, caption: "Hello", alt: "A photo" }, ["alt"], /image_url, caption, alt_text, dry_run/],
    ["instagram_publish_story", { image_url: IMAGE_URL, caption: "Hello" }, ["caption"], /image_url, dry_run/],
    ["instagram_publish_story", { image_url: IMAGE_URL, caption: "Hello", alt_text: "A photo" }, ["caption", "alt_text"], /image_url, dry_run/],
  ];
  for (const [tool, args, unknown, accepted] of cases) {
    for (const dry_run of [undefined, false, true]) {
      const { text, calls, isError } = await h.call(tool, dry_run === undefined ? args : { ...args, dry_run });
      const label = `${tool} ${JSON.stringify(args)} dry_run=${dry_run}`;
      assert.equal(isError, true, label);
      for (const key of unknown) assert.match(text, new RegExp(`\\b${key}\\b`), label);
      assert.match(text, /Unknown argument/, label);
      assert.match(text, accepted, label);
      assert.match(text, /Nothing was sent/, label);
      assert.equal(calls.length, 0, label);
    }
  }
  // Clients see the same rule in the tools' input schemas.
  const { tools } = await h.client.listTools();
  for (const name of ["instagram_publish_image", "instagram_publish_story"]) {
    assert.equal(tools.find((t) => t.name === name)?.inputSchema.additionalProperties, false, name);
  }
  await h.close();
});

test("a cancel before media_publish sends nothing more, releases the lock, and names the container", async () => {
  // Canceled while the container is IN_PROGRESS, during the wait between checks.
  {
    const ac = new AbortController();
    const h = await harness(publishRoute({ statuses: ["IN_PROGRESS", "FINISHED"] }), tokenDir(true), {
      sleep: async () => {
        ac.abort();
        await new Promise((r) => setImmediate(r));
      },
    });
    const { calls } = await h.canceled("instagram_publish_image", { image_url: IMAGE_URL }, ac.signal);
    assert.equal(containerPosts(calls).length, 1);
    assert.equal(publishPosts(calls).length, 0);
    assert.equal(calls.filter((c) => c.url.pathname === CONTAINER_PATH).length, 1, "no status check after the cancel");
    const next = await h.call("instagram_publish_story", { image_url: IMAGE_URL });
    assert.equal(next.isError, false, next.text);
    assert.equal(publishPosts(next.calls).length, 1);
    await h.close();
  }
  // Canceled just after the container reports FINISHED.
  {
    const ac = new AbortController();
    const route = publishRoute();
    const h = await harness((u, c) => {
      const r = route(u, c);
      if (c.method === "GET" && u.pathname === CONTAINER_PATH) ac.abort();
      return r;
    });
    const { calls } = await h.canceled("instagram_publish_image", { image_url: IMAGE_URL }, ac.signal);
    assert.equal(containerPosts(calls).length, 1);
    assert.equal(publishPosts(calls).length, 0);
    await h.close();
  }
  // The error the handler returns names the container and its last status.
  for (const [statuses, last] of [
    [["IN_PROGRESS", "FINISHED"], /last status IN_PROGRESS/],
    [["FINISHED"], /last status FINISHED/],
  ] as Array<[string[], RegExp]>) {
    const ac = new AbortController();
    const route = publishRoute({ statuses });
    const h = await harness(
      (u, c) => {
        const r = route(u, c);
        if (statuses.length === 1 && c.method === "GET" && u.pathname === CONTAINER_PATH) ac.abort();
        return r;
      },
      tokenDir(true),
      { sleep: async () => ac.abort() }
    );
    const { json, calls, isError } = await h.direct("instagram_publish_image", { image_url: IMAGE_URL }, ac.signal);
    assert.equal(isError, true);
    assert.equal(publishPosts(calls).length, 0);
    assert.match(json.error, /canceled/);
    assert.match(json.error, new RegExp(`container ${CONTAINER_ID}`));
    assert.match(json.error, last);
    assert.match(json.error, /not published/);
    const next = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
    assert.equal(publishPosts(next.calls).length, 1, "the lock is released after a cancel");
    await h.close();
  }
  // Canceled before the call started: nothing is sent at all.
  {
    const ac = new AbortController();
    ac.abort();
    const h = await harness(publishRoute());
    const { json, calls } = await h.direct("instagram_publish_image", { image_url: IMAGE_URL }, ac.signal);
    assert.equal(calls.length, 0);
    assert.match(json.error, /canceled before anything was sent/);
    await h.close();
  }
});

test("a cancel after media_publish was sent changes nothing: the call finishes and reports the post", async () => {
  const ac = new AbortController();
  const route = publishRoute();
  const h = await harness((u, c) => {
    if (c.method === "POST" && u.pathname === PUBLISH_PATH) ac.abort();
    return route(u, c);
  });
  const { json, calls, isError } = await h.direct("instagram_publish_image", { image_url: IMAGE_URL }, ac.signal);
  assert.equal(isError, false);
  assert.equal(json.published, true);
  assert.equal(json.media_id, MEDIA_ID);
  assert.equal(publishPosts(calls).length, 1);
  await h.close();
});

test("the whole publish call stays within its time budget, and never publishes once it has run out", async () => {
  // A container create that answers after 26 s leaves no time to check it.
  {
    const clock = { now: 0 };
    const route = publishRoute();
    const h = await harness(
      (u, c) => {
        if (c.method === "POST" && u.pathname === MEDIA_PATH) clock.now += 26_000;
        return route(u, c);
      },
      tokenDir(true),
      { clock }
    );
    const { json, calls, isError } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
    assert.equal(isError, true);
    assert.equal(publishPosts(calls).length, 0);
    assert.equal(calls.length, 1);
    assert.match(json.error, new RegExp(`Container ${CONTAINER_ID}`));
    assert.match(json.error, /not published/);
    await h.close();
  }
  // A FINISHED status that arrives after the time for publishing has passed.
  {
    const clock = { now: 0 };
    const route = publishRoute({ statuses: ["IN_PROGRESS", "FINISHED"] });
    const h = await harness(
      (u, c) => {
        if (c.method === "GET" && u.pathname === CONTAINER_PATH) clock.now += 14_000;
        return route(u, c);
      },
      tokenDir(true),
      { clock }
    );
    const { json, calls, isError } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
    assert.equal(isError, true);
    assert.equal(publishPosts(calls).length, 0);
    assert.match(json.error, new RegExp(`Container ${CONTAINER_ID}`));
    assert.match(json.error, /last status FINISHED/);
    assert.match(json.error, /not published/);
    await h.close();
  }
  // Every request's timeout is cut to the time left: a status check with 3 s
  // left before publishing gets a 3 s timeout, not the usual 5 s.
  {
    const clock = { now: 0 };
    const route = publishRoute();
    const h = await harness(
      (u, c) => {
        if (c.method === "POST" && u.pathname === MEDIA_PATH) clock.now += 24_000;
        if (c.method === "GET" && u.pathname === CONTAINER_PATH) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
        return route(u, c);
      },
      tokenDir(true),
      { clock }
    );
    const { json, calls } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
    assert.equal(publishPosts(calls).length, 0);
    assert.match(json.error, /no response within 3s/);
    await h.close();
  }
  // The publish POST gets its reserved 15 s.
  {
    const route = publishRoute();
    const h = await harness((u, c) => {
      if (c.method === "POST" && u.pathname === PUBLISH_PATH) throw Object.assign(new Error("timed out"), { name: "TimeoutError" });
      return route(u, c);
    });
    const { json, calls } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
    assert.equal(publishPosts(calls).length, 1);
    assert.match(json.error, /Publish outcome unknown/);
    assert.match(json.error, /no response within 15s/);
    await h.close();
  }
});

test("a slow call that stays within the budget still publishes exactly once", async () => {
  const clock = { now: 0 };
  const route = publishRoute({ statuses: ["IN_PROGRESS", "IN_PROGRESS", "FINISHED"] });
  const slow: Record<string, number> = {
    [`GET /v27.0/me/assigned_instagram_accounts`]: 3_000,
    [`POST ${MEDIA_PATH}`]: 8_000,
    [`GET ${CONTAINER_PATH}`]: 3_000,
    [`POST ${PUBLISH_PATH}`]: 10_000,
    [`GET ${MEDIA_ID_PATH}`]: 2_000,
  };
  const h = await harness(
    (u, c) => {
      clock.now += slow[`${c.method} ${u.pathname}`] ?? 0;
      if (u.pathname === "/v27.0/me/assigned_instagram_accounts") return { body: { data: [{ id: FAKE_USER_ID, username: FAKE_USERNAME }] } };
      return route(u, c);
    },
    tokenDir(true, { userId: false }),
    { clock }
  );
  const { json, calls, isError, text } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
  assert.equal(isError, false, text);
  assert.equal(containerPosts(calls).length, 1);
  assert.equal(publishPosts(calls).length, 1);
  assert.equal(json.permalink, "https://www.instagram.com/p/AAA/");
  assert.ok(clock.now <= 45_000, `took ${clock.now} ms`);
  await h.close();
});

test("an expired token on the status check or on media_publish still gives the save-token command", async () => {
  const expired = { status: 400, body: { error: { message: "Error validating access token", code: 190 } } };
  const route = publishRoute({ publish: expired });
  const status = await harness((u, c) => (c.method === "GET" && u.pathname === CONTAINER_PATH ? expired : route(u, c)));
  const r1 = await status.call("instagram_publish_image", { image_url: IMAGE_URL });
  assert.match(r1.json.error, new RegExp(`status of container ${CONTAINER_ID}, so it was not published`));
  assert.match(r1.json.error, /Then run: pbpaste \| instagram-mcp save-token --slug test/);
  assert.equal(publishPosts(r1.calls).length, 0);
  await status.close();

  const publish = await harness(route);
  const r2 = await publish.call("instagram_publish_image", { image_url: IMAGE_URL });
  assert.match(r2.json.error, /Publish outcome unknown/);
  assert.match(r2.json.error, /may or may not have gone out/);
  assert.match(r2.json.error, /Then run: pbpaste \| instagram-mcp save-token --slug test/);
  assert.equal(publishPosts(r2.calls).length, 1);
  await publish.close();
});

test("a rejected container (code 100) does not suggest the account is no longer assigned; the publishing limit still does", async () => {
  const h = await harness(
    publishRoute({
      create: { status: 400, body: { error: { message: "Only photo or video can be accepted as media type.", code: 100, error_subcode: 2207052 } } },
    })
  );
  for (const tool of ["instagram_publish_image", "instagram_publish_story"]) {
    const { json, calls } = await h.call(tool, { image_url: IMAGE_URL });
    assert.match(json.error, /Creating the media container failed, so nothing was published/);
    assert.doesNotMatch(json.error, /may no longer be assigned/, tool);
    assert.equal(calls.length, 1);
  }
  await h.close();

  const limit = await harness(() => ({ status: 400, body: { error: { message: "Unsupported get request.", code: 100, error_subcode: 33 } } }));
  const { json } = await limit.call("instagram_publishing_limit");
  assert.match(json.error, /may no longer be assigned/);
  await limit.close();
});

test("IN_PROGRESS is checked again every 2 s until FINISHED, then published once", async () => {
  const h = await harness(publishRoute({ statuses: ["IN_PROGRESS", "IN_PROGRESS", "FINISHED"] }));
  const { calls, sleeps, isError } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
  assert.equal(isError, false);
  assert.equal(calls.filter((c) => c.url.pathname === CONTAINER_PATH).length, 3);
  assert.deepEqual(sleeps, [2000, 2000]);
  assert.equal(publishPosts(calls).length, 1);
  await h.close();
});

test("a container that is not FINISHED is never published, and the error names it and its last status", async () => {
  for (const [statuses, last] of [
    [["ERROR"], /last status ERROR/],
    [["IN_PROGRESS", "EXPIRED"], /last status EXPIRED/],
    [["SOMETHING_NEW"], /unrecognized status \(last status "SOMETHING_NEW"\)/],
    [[undefined], /unrecognized status \(last status none\)/],
    [["PUBLISHED"], /reported PUBLISHED before this call published it \(last status PUBLISHED\)/],
  ] as Array<[Array<string | undefined>, RegExp]>) {
    for (const tool of ["instagram_publish_image", "instagram_publish_story"]) {
      const h = await harness(publishRoute({ statuses }));
      const { json, calls, isError } = await h.call(tool, { image_url: IMAGE_URL });
      assert.equal(isError, true);
      assert.equal(publishPosts(calls).length, 0, `${tool} ${statuses}`);
      assert.equal(containerPosts(calls).length, 1);
      assert.match(json.error, new RegExp(`Container ${CONTAINER_ID}`));
      assert.match(json.error, last);
      await h.close();
    }
  }
});

test("a container still IN_PROGRESS when the time for checking runs out is not published", async () => {
  const h = await harness(publishRoute({ statuses: ["IN_PROGRESS"] }));
  const { json, calls, sleeps, isError } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
  assert.equal(isError, true);
  assert.equal(publishPosts(calls).length, 0);
  // Checks at 0, 2, ... 24 s: the last one that still leaves 2 s for a request
  // before the 27 s mark, after which only the publish slice remains.
  assert.equal(calls.filter((c) => c.url.pathname === CONTAINER_PATH).length, 13);
  assert.equal(sleeps.reduce((a, b) => a + b, 0), 24_000);
  assert.match(json.error, new RegExp(`Container ${CONTAINER_ID} was still IN_PROGRESS .*\\(last status IN_PROGRESS\\), so it was not published`));
  await h.close();
});

test("a failed status check is not published, and names the container", async () => {
  const route = publishRoute();
  const h = await harness((u, c) => (c.method === "GET" && u.pathname === CONTAINER_PATH ? { status: 500, body: "oops" } : route(u, c)));
  const { json, calls, isError } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
  assert.equal(isError, true);
  assert.equal(publishPosts(calls).length, 0);
  assert.match(json.error, new RegExp(`status of container ${CONTAINER_ID}, so it was not published`));
  await h.close();
});

test("a failed container create publishes nothing and says so", async () => {
  for (const create of [
    { status: 400, body: { error: { message: "Invalid parameter", code: 100 } } },
    { status: 200, body: { nope: true } },
    { status: 200, body: { id: "../me" } },
    { status: 200, body: '{"id": 17900000000000001}' },
  ]) {
    const h = await harness(publishRoute({ create }));
    const { json, calls, isError } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
    assert.equal(isError, true);
    assert.equal(calls.length, 1, JSON.stringify(create));
    assert.match(json.error, /nothing was published/);
    await h.close();
  }
});

const hashtags = (n: number) => Array.from({ length: n }, (_, i) => `#t${i}`).join(" ");
const mentions = (n: number) => Array.from({ length: n }, (_, i) => `@u${i}`).join(" ");

test("each input over a limit is refused before any request", async () => {
  const h = await harness(publishRoute());
  const cases: Array<[string, Record<string, unknown>, RegExp]> = [
    ["instagram_publish_image", { image_url: "http://example.com/a.jpg" }, /must be an https URL/],
    ["instagram_publish_image", { image_url: "not a url" }, /not a valid URL/],
    ["instagram_publish_image", { image_url: " https://example.com/a.jpg" }, /whitespace/],
    ["instagram_publish_image", { image_url: "https://exa\tmple.com/a.jpg" }, /whitespace or control character/],
    ["instagram_publish_image", { image_url: "https://example.com/a\n.jpg" }, /whitespace or control character/],
    ["instagram_publish_story", { image_url: "https://example.com/a b.jpg" }, /whitespace or control character/],
    ["instagram_publish_image", { image_url: "https://user:secret@example.com/a.jpg" }, /user name or password/],
    ["instagram_publish_story", { image_url: "https://user@example.com/a.jpg" }, /user name or password/],
    ["instagram_publish_image", { image_url: IMAGE_URL, caption: "＃a ".repeat(31) }, /31 hashtags; the limit is 30/],
    ["instagram_publish_story", { image_url: "http://example.com/a.jpg" }, /must be an https URL/],
    ["instagram_publish_story", { image_url: "ftp://example.com/a.jpg" }, /must be an https URL/],
    ["instagram_publish_image", { image_url: IMAGE_URL, caption: "x".repeat(2201) }, /caption is 2201 characters/],
    ["instagram_publish_image", { image_url: IMAGE_URL, caption: "😀".repeat(1101) }, /caption is 2202 characters \(UTF-16 code units/],
    ["instagram_publish_image", { image_url: IMAGE_URL, caption: hashtags(31) }, /31 hashtags; the limit is 30/],
    ["instagram_publish_image", { image_url: IMAGE_URL, caption: mentions(21) }, /21 @-mentions/],
    ["instagram_publish_image", { image_url: IMAGE_URL, caption: "a\uD800b" }, /unpaired surrogate/],
    ["instagram_publish_image", { image_url: IMAGE_URL, alt_text: "x".repeat(1001) }, /alt_text is 1001 characters/],
  ];
  for (const [tool, args, error] of cases) {
    for (const dry_run of [false, true]) {
      const { json, calls, isError } = await h.call(tool, { ...args, dry_run });
      assert.equal(isError, true, `${tool} ${JSON.stringify(args).slice(0, 60)}`);
      assert.match(json.error, error);
      assert.match(json.error, /Nothing was sent/);
      assert.equal(calls.length, 0);
    }
  }
  await h.close();
});

test("inputs exactly at each limit are accepted and published unchanged", async () => {
  const tagged = `${hashtags(30)} ${mentions(20)} `;
  const caption = tagged + "x".repeat(2200 - tagged.length);
  assert.equal(caption.length, 2200);
  const alt = "y".repeat(1000);
  for (const [c, a] of [
    [caption, alt],
    ["😀".repeat(1100), undefined],
  ]) {
    const h = await harness(publishRoute());
    const { calls, isError, text } = await h.call("instagram_publish_image", { image_url: IMAGE_URL, caption: c, ...(a ? { alt_text: a } : {}) });
    assert.equal(isError, false, text);
    const [create] = containerPosts(calls);
    assert.equal(create.form?.get("caption"), c);
    if (a) assert.equal(create.form?.get("alt_text"), a);
    assert.equal(publishPosts(calls).length, 1);
    await h.close();
  }
});

test("dry_run sends nothing and shows the requests without the token", async () => {
  const h = await harness(publishRoute());
  const img = await h.call("instagram_publish_image", { image_url: IMAGE_URL, caption: "Hi", alt_text: "", dry_run: true });
  assert.equal(img.isError, false);
  assert.equal(img.calls.length, 0);
  assert.ok(!img.text.includes(FAKE_TOKEN));
  assert.ok(!img.text.includes("access_token"));
  assert.equal(img.json.dry_run, true);
  assert.deepEqual(
    img.json.requests.map((r: any) => `${r.method} ${r.path}`),
    [`POST ${MEDIA_PATH}`, "GET /v27.0/{container-id}", `POST ${PUBLISH_PATH}`, "GET /v27.0/{media-id}"]
  );
  assert.deepEqual(img.json.requests[0].params, { image_url: IMAGE_URL, caption: "Hi" });
  assert.deepEqual(img.json.requests[2].params, { creation_id: "{container-id}" });

  const story = await h.call("instagram_publish_story", { image_url: IMAGE_URL, dry_run: true });
  assert.equal(story.calls.length, 0);
  assert.deepEqual(story.json.requests[0].params, { image_url: IMAGE_URL, media_type: "STORIES" });
  await h.close();

  const lookup = await harness(publishRoute(), tokenDir(true, { userId: false }));
  const r = await lookup.call("instagram_publish_image", { image_url: IMAGE_URL, dry_run: true });
  assert.equal(r.calls.length, 0);
  assert.match(r.json.requests[0].path, /^\/v27\.0\/\{ig-user-id: looked up from the token when publishing\}\/media$/);
  await lookup.close();
});

test("a failed or unreadable publish response is reported as an unknown outcome and never retried", async () => {
  const failures: Array<[string, Reply | (() => Reply)]> = [
    ["5xx with a Meta error", { status: 500, body: { error: { message: `Service temporarily unavailable ${FAKE_TOKEN}`, code: 2 } } }],
    ["5xx with an HTML body", { status: 503, body: `<html>unavailable ${FAKE_TOKEN}</html>` }],
    ["200 with a non-JSON body", { status: 200, body: "<html>ok?</html>" }],
    ["200 with no id", { status: 200, body: { success: true } }],
    ["200 with a numeric id", { status: 200, body: '{"id": 18000000000000099}' }],
    ["4xx", { status: 400, body: { error: { message: "Media ID is not available", code: 9007 } } }],
    [
      "a network error",
      () => {
        throw new TypeError(`fetch failed for access_token=${FAKE_TOKEN}`);
      },
    ],
  ];
  for (const [label, publish] of failures) {
    for (const tool of ["instagram_publish_image", "instagram_publish_story"]) {
      const h = await harness(publishRoute({ publish }));
      const { json, calls, isError, text } = await h.call(tool, { image_url: IMAGE_URL });
      assert.equal(isError, true, label);
      assert.equal(publishPosts(calls).length, 1, `${label}: exactly one publish POST`);
      assert.equal(containerPosts(calls).length, 1, label);
      assert.match(json.error, /Publish outcome unknown/, label);
      assert.match(json.error, new RegExp(`container ${CONTAINER_ID}`), label);
      assert.match(json.error, /may or may not have gone out/, label);
      assert.match(json.error, tool === "instagram_publish_image" ? /Check instagram_recent_media before trying again/ : /Check instagram_stories before trying again/);
      assert.ok(!text.includes(FAKE_TOKEN), `${label} leaked the token`);
      await h.close();
    }
  }
});

test("when reading the published post fails, the call still succeeds with the media id", async () => {
  for (const details of [
    { status: 500, body: { error: { message: "Temporary failure", code: 2 } } },
    { status: 200, body: "not json" },
  ]) {
    const h = await harness(publishRoute({ details }));
    const { json, calls, isError } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
    assert.equal(isError, false);
    assert.equal(json.published, true);
    assert.equal(json.media_id, MEDIA_ID);
    assert.equal(json.container_id, CONTAINER_ID);
    assert.match(json.note, /Published, but its details could not be read.*Do not publish again/s);
    assert.equal(publishPosts(calls).length, 1);
    await h.close();
  }
});

test("a second publish call while one is in flight is refused before any request", async () => {
  let release!: () => void;
  let sleeping!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const asleep = new Promise<void>((r) => (sleeping = r));
  const h = await harness(publishRoute({ statuses: ["IN_PROGRESS", "FINISHED"] }), tokenDir(true), {
    sleep: async () => {
      sleeping();
      await gate;
    },
  });
  const first = h.call("instagram_publish_image", { image_url: IMAGE_URL });
  // Fails instead of hanging if the first call ends without ever waiting.
  const reachedWait = await Promise.race([asleep.then(() => true), first.then(() => false)]);
  assert.ok(reachedWait, "the first publish call should be waiting on its container");
  const second = await h.call("instagram_publish_story", { image_url: IMAGE_URL });
  assert.equal(second.isError, true);
  assert.match(second.json.error, /Another publish call is still running/);
  assert.equal(second.calls.length, 0);
  release();
  const r1 = await first;
  assert.equal(r1.isError, false);
  // The lock is released once a call finishes.
  const third = await h.call("instagram_publish_story", { image_url: IMAGE_URL });
  assert.equal(third.isError, false);
  assert.equal(publishPosts(third.calls).length, 1);
  await h.close();
});

test("a denied publish names instagram_content_publish", async () => {
  const h = await harness(publishRoute({ create: { status: 403, body: { error: { message: "(#10) Application does not have permission for this action", code: 10 } } } }));
  const { json, calls } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
  assert.match(json.error, /instagram_content_publish/);
  assert.equal(publishPosts(calls).length, 0);
  await h.close();
});

test("instagram_publishing_limit is a single GET and returns quota_usage and config", async () => {
  const h = await harness((u) =>
    u.pathname === `/v27.0/${FAKE_USER_ID}/content_publishing_limit`
      ? { body: { data: [{ quota_usage: 3, config: { quota_total: 100, quota_duration: 86400 } }] } }
      : undefined
  );
  const { json, calls, isError } = await h.call("instagram_publishing_limit");
  assert.equal(isError, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(p(calls[0], "fields"), "quota_usage,config");
  assert.deepEqual(json, { quota_usage: 3, config: { quota_total: 100, quota_duration: 86400 } });
  await h.close();
});

// The real clock (performance.now) returns fractions of a millisecond, and
// AbortSignal.timeout refuses a non-integer delay, so every timeout cut to
// the time left has to be a whole number.
test("a fractional clock still yields whole-millisecond timeouts, so a slow but valid call publishes and reads its details", async () => {
  const clock = { now: 1000.25 };
  const route = publishRoute();
  const h = await harness(
    (u, c) => {
      // Leaves a fractional 2999.5 ms before the publish reserve for the status check.
      if (c.method === "POST" && u.pathname === MEDIA_PATH) clock.now += 24_000.5;
      // Leaves a fractional 2499.5 ms of the whole budget for the details read.
      if (c.method === "POST" && u.pathname === PUBLISH_PATH) clock.now += 18_500;
      return route(u, c);
    },
    tokenDir(true),
    { clock }
  );
  const { json, calls, isError, text } = await h.call("instagram_publish_image", { image_url: IMAGE_URL });
  assert.equal(isError, false, text);
  assert.equal(publishPosts(calls).length, 1);
  assert.equal(json.media_id, MEDIA_ID);
  assert.equal(json.permalink, "https://www.instagram.com/p/AAA/");
  assert.equal(json.note, undefined);
  await h.close();
});

const commentsRoute = (owner: string | undefined, pages: unknown[]): Route => (u) => {
  if (u.pathname === "/v27.0/18000000000000001") return { body: { id: "18000000000000001", ...(owner ? { owner: { id: owner } } : {}) } };
  if (u.pathname === "/v27.0/18000000000000001/comments") {
    const i = Number(u.searchParams.get("after") ?? "0");
    return { body: pages[i] };
  }
  return undefined;
};

const COMMENT_A = { id: "17900000000000001", text: "Line one\nline two 😀 & more", timestamp: "2026-12-20T10:00:00+0000", username: "fan_one", from: { id: "1001", username: "fan_one" }, like_count: 2, hidden: false };
const REPLY_A = { id: "17900000000000002", text: "Thanks!", timestamp: "2026-12-20T11:00:00+0000", from: { id: "1002", username: FAKE_USERNAME }, like_count: 0, hidden: false, parent_id: "17900000000000001" };

test("instagram_media_comments checks the owner, then reads comments with author, whole text and replies", async () => {
  const h = await harness(commentsRoute(FAKE_USER_ID, [{ data: [{ ...COMMENT_A, replies: { data: [REPLY_A] } }] }]));
  const { json, calls, isError } = await h.call("instagram_media_comments", { media_id: "18000000000000001" });
  assert.equal(isError, false);
  assert.deepEqual(calls.map((c) => c.url.pathname), ["/v27.0/18000000000000001", "/v27.0/18000000000000001/comments"]);
  assert.equal(p(calls[0], "fields"), "owner");
  assert.equal(
    p(calls[1], "fields"),
    "id,text,timestamp,username,from{id,username},like_count,hidden,parent_id,replies{id,text,timestamp,username,from{id,username},like_count,hidden,parent_id}"
  );
  assert.equal(p(calls[1], "limit"), "50");
  assert.deepEqual(json, {
    media_id: "18000000000000001",
    count: 1,
    moreAvailable: false,
    comments: [
      {
        id: COMMENT_A.id, text: COMMENT_A.text, timestamp: COMMENT_A.timestamp, username: "fan_one", like_count: 2, hidden: false, from_id: "1001",
        replies: [{ id: REPLY_A.id, text: "Thanks!", timestamp: REPLY_A.timestamp, like_count: 0, hidden: false, parent_id: REPLY_A.parent_id, username: FAKE_USERNAME, from_id: "1002" }],
      },
    ],
  });
  await h.close();
});

test("instagram_media_comments follows paging up to limit, can leave out replies, and flags more replies", async () => {
  const next = "https://graph.facebook.com/v27.0/18000000000000001/comments?after=1";
  const page0 = { data: [{ ...COMMENT_A, replies: { data: [REPLY_A], paging: { next: "https://graph.facebook.com/v27.0/x/replies?after=z" } } }], paging: { next } };
  const page1 = { data: [{ ...COMMENT_A, id: "17900000000000003" }, { ...COMMENT_A, id: "17900000000000004" }] };
  const h = await harness(commentsRoute(FAKE_USER_ID, [page0, page1]));
  const r1 = await h.call("instagram_media_comments", { media_id: "18000000000000001", limit: 2 });
  assert.equal(r1.calls.length, 3);
  assert.equal(p(r1.calls[1], "limit"), "2");
  assert.deepEqual(r1.json.comments.map((c: any) => c.id), [COMMENT_A.id, "17900000000000003"]);
  assert.equal(r1.json.comments[0].moreRepliesAvailable, true);
  // The last page held one more comment than fit under limit.
  assert.equal(r1.json.moreAvailable, true);
  const r3 = await h.call("instagram_media_comments", { media_id: "18000000000000001", limit: 3 });
  assert.equal(r3.json.count, 3);
  assert.equal(r3.json.moreAvailable, false);
  const r2 = await h.call("instagram_media_comments", { media_id: "18000000000000001", limit: 1, include_replies: false });
  assert.ok(!p(r2.calls[1], "fields")!.includes("replies"));
  assert.equal(r2.json.comments[0].replies, undefined);
  assert.equal(r2.json.moreAvailable, true);
  await h.close();
});

test("instagram_media_comments refuses another account's media before reading comments, and warns when no owner comes back", async () => {
  const other = await harness(commentsRoute(FAKE_USER_ID_2, [{ data: [] }]));
  const r1 = await other.call("instagram_media_comments", { media_id: "18000000000000001" });
  assert.equal(r1.isError, true);
  assert.match(r1.json.error, new RegExp(`belongs to Instagram account id ${FAKE_USER_ID_2}`));
  assert.equal(r1.calls.length, 1);
  await other.close();
  const none = await harness(commentsRoute(undefined, [{ data: [] }]));
  const r2 = await none.call("instagram_media_comments", { media_id: "18000000000000001" });
  assert.equal(r2.isError, false);
  assert.equal(r2.json.count, 0);
  assert.ok(r2.json.warnings.some((w: string) => /did not return the owner/.test(w)));
  await none.close();
  const bad = await harness(commentsRoute(FAKE_USER_ID, []));
  const r3 = await bad.call("instagram_media_comments", { media_id: "../me" });
  assert.equal(r3.isError, true);
  assert.equal(r3.calls.length, 0);
  await bad.close();
});

test("instagram_media_comments stops within the call's time when pages are slow, and caps each request to the time left", async () => {
  const clock = { now: 0 };
  const timeouts: number[] = [];
  let page = 0;
  const h = await harness(
    (u) => {
      clock.now += 20_000; // every response takes 20 s
      if (u.pathname === "/v27.0/18000000000000001") return { body: { id: "18000000000000001", owner: { id: FAKE_USER_ID } } };
      page += 1;
      return { body: { data: [{ ...COMMENT_A, id: `1790000000000010${page}` }], paging: { next: `https://graph.facebook.com/v27.0/18000000000000001/comments?after=${page}` } } };
    },
    tokenDir(true),
    { clock }
  );
  const orig = AbortSignal.timeout;
  AbortSignal.timeout = (ms: number) => (timeouts.push(ms), orig.call(AbortSignal, ms));
  try {
    const { json, calls, isError } = await h.call("instagram_media_comments", { media_id: "18000000000000001", limit: 10 });
    assert.equal(isError, true);
    assert.match(json.error, /time ran out.*smaller limit/);
    assert.equal(calls.length, 3, "owner read and two pages fit in 45 s; no third page is started");
    assert.ok(clock.now <= 60_000);
    assert.ok(timeouts.every((ms) => ms <= 30_000));
    assert.ok(timeouts[timeouts.length - 1] <= 5_000, `last request was cut to the time left, got ${timeouts[timeouts.length - 1]}`);
  } finally {
    AbortSignal.timeout = orig;
    await h.close();
  }
});

test("a denied comment read names instagram_manage_comments", async () => {
  const h = await harness((u) => {
    if (u.pathname === "/v27.0/18000000000000001") return { body: { id: "18000000000000001", owner: { id: FAKE_USER_ID } } };
    return { status: 403, body: { error: { message: "(#10) Application does not have permission for this action", code: 10 } } };
  });
  const { json, isError } = await h.call("instagram_media_comments", { media_id: "18000000000000001" });
  assert.equal(isError, true);
  assert.match(json.error, /Reading comments needs the instagram_manage_comments permission/);
  await h.close();
});

const PUBLISH_TOOLS = new Set(["instagram_publish_image", "instagram_publish_story"]);
const READ_TOOLS = new Set([
  "instagram_account",
  "instagram_recent_media",
  "instagram_stories",
  "instagram_media_insights",
  "instagram_account_insights",
  "instagram_weekly_metrics",
  "instagram_publishing_limit",
  "instagram_media_comments",
]);

test("every request went to graph.facebook.com; read tools only GET; only the publish tools POST, only to /{id}/media and /{id}/media_publish; no output held the token", () => {
  assert.ok(allCalls.length > 15, `expected the tests above to have made requests, got ${allCalls.length}`);
  const posts = allCalls.filter((c) => c.method === "POST");
  assert.ok(posts.length > 10, "expected the publishing tests to have made POSTs");
  for (const tool of READ_TOOLS) {
    assert.ok(allCalls.some((c) => c.tool === tool), `no request recorded for ${tool}`);
  }
  for (const c of allCalls) {
    assert.ok(READ_TOOLS.has(c.tool) || PUBLISH_TOOLS.has(c.tool), `unknown tool ${c.tool}`);
    assert.equal(c.url.protocol, "https:");
    assert.equal(c.url.host, "graph.facebook.com");
    assert.equal(c.redirect, "error");
    assert.equal(c.hasSignal, true);
    if (READ_TOOLS.has(c.tool)) {
      assert.equal(c.method, "GET", `${c.tool} sent ${c.method} ${c.url.pathname}`);
    } else if (c.method === "POST") {
      assert.match(c.url.pathname, /^\/v27\.0\/\d+\/(media|media_publish)$/);
      assert.equal(c.url.search, "", "a POST carries nothing in its query string");
    } else {
      assert.equal(c.method, "GET");
    }
  }
  assert.ok(allOutputs.length > 15);
  for (const o of allOutputs) assert.ok(!o.includes(FAKE_TOKEN));
});
