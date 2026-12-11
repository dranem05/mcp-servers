import { test } from "node:test";
import assert from "node:assert/strict";
import { apiErrorFrom, buildUrl, DEFAULT_API_VERSION, FetchLike, graphGet, graphGetPaged, graphPost, InstagramApiError, redact } from "./graph.js";
import { FAKE_TOKEN, fakeFetch } from "./testing.js";

test("buildUrl pins the version, host and params, and drops empty params", () => {
  const u = buildUrl(DEFAULT_API_VERSION, "/me", { fields: "user_id,username", since: undefined, until: "" });
  assert.equal(u.toString(), "https://graph.facebook.com/v27.0/me?fields=user_id%2Cusername");
});

test("graphGet issues a GET with the token as access_token", async () => {
  const { fetch, calls } = fakeFetch(() => ({ body: { ok: true } }));
  const body = await graphGet(fetch, buildUrl("v27.0", "me"), FAKE_TOKEN);
  assert.deepEqual(body, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "GET");
  assert.equal(calls[0].url.host, "graph.facebook.com");
  assert.equal(calls[0].url.searchParams.get("access_token"), FAKE_TOKEN);
  assert.equal(calls[0].redirect, "error");
  assert.equal(calls[0].hasSignal, true);
});

test("graphGet refuses any host other than graph.facebook.com, and plain http", async () => {
  const { fetch, calls } = fakeFetch(() => ({ body: {} }));
  await assert.rejects(graphGet(fetch, new URL("https://graph.instagram.com/v27.0/me"), FAKE_TOKEN), /only https:\/\/graph\.facebook\.com/);
  await assert.rejects(graphGet(fetch, new URL("http://graph.facebook.com/v27.0/me"), FAKE_TOKEN), /only https/);
  await assert.rejects(graphGet(fetch, new URL("https://graph.facebook.com.example.com/v27.0/me"), FAKE_TOKEN), /only https/);
  assert.equal(calls.length, 0);
});

const rateLimits: Array<[number, RegExp]> = [
  [4, /app has made too many calls/],
  [17, /account has made too many calls/],
  [32, /too many calls for this account/],
  [613, /within the last hour/],
];
for (const [code, hint] of rateLimits) {
  test(`Meta error code ${code} maps to a readable rate-limit message`, () => {
    const e = apiErrorFrom(400, JSON.stringify({ error: { message: "(#" + code + ") limit reached", type: "OAuthException", code } }), []);
    assert.ok(e instanceof InstagramApiError);
    assert.equal(e.code, code);
    assert.match(e.message, new RegExp(`code ${code}`));
    assert.match(e.message, /limit reached/);
    assert.match(e.message, hint);
  });
}

test("an invalid-metric error keeps Meta's message and adds the metric hint", () => {
  const body = JSON.stringify({ error: { message: "(#100) metric[0] must be one of the following values: views, reach", code: 100 } });
  const e = apiErrorFrom(400, body, []);
  assert.match(e.message, /metric\[0\] must be one of/);
  assert.match(e.message, /Hint: A metric, breakdown/);
});

test("code 190 points at generating a new token and save-token", () => {
  const e = apiErrorFrom(400, JSON.stringify({ error: { message: "Error validating access token", code: 190, error_subcode: 463 } }), []);
  assert.match(e.message, /subcode 463/);
  assert.match(e.message, /save-token/);
});

test("the token never appears in an API error, even when Meta echoes it", async () => {
  const { fetch } = fakeFetch(() => ({
    status: 400,
    body: { error: { message: `Invalid OAuth access token - Cannot parse access token ${FAKE_TOKEN}`, code: 190 } },
  }));
  const err = await graphGet(fetch, buildUrl("v27.0", "me"), FAKE_TOKEN).catch((e) => e);
  assert.ok(err instanceof Error);
  assert.match(err.message, /Cannot parse access token \[redacted\]/);
  assert.ok(!err.message.includes(FAKE_TOKEN));
  assert.ok(!JSON.stringify(err).includes(FAKE_TOKEN));
});

test("the token never appears in a non-JSON error body or a network error", async () => {
  const html = fakeFetch(() => ({ status: 502, body: `<html>bad gateway ${FAKE_TOKEN}</html>` }));
  const e1 = await graphGet(html.fetch, buildUrl("v27.0", "me"), FAKE_TOKEN).catch((e) => e);
  assert.match(e1.message, /HTTP 502/);
  assert.ok(!e1.message.includes(FAKE_TOKEN));

  const failing: FetchLike = async (url) => {
    throw new TypeError(`fetch failed for ${url}`);
  };
  const e2 = await graphGet(failing, buildUrl("v27.0", "me"), FAKE_TOKEN).catch((e) => e);
  assert.match(e2.message, /Network error/);
  assert.ok(!e2.message.includes(FAKE_TOKEN));
});

test("redact also replaces the URL-encoded and form-encoded forms of a secret", () => {
  const secret = "abc/def+ghi=jkl mno~pq";
  const pct = encodeURIComponent(secret);
  const form = new URLSearchParams({ x: secret }).toString().slice(2);
  assert.notEqual(pct, secret);
  assert.notEqual(form, pct);
  const out = redact(`raw ${secret} pct ${pct} form ${form}`, [secret]);
  assert.equal(out, "raw [redacted] pct [redacted] form [redacted]");
  // A secret that encodes to itself is replaced exactly as before.
  assert.equal(redact(`a ${FAKE_TOKEN} b`, [FAKE_TOKEN]), "a [redacted] b");
});

test("a network error that echoes the request never carries the token in its encoded form", async () => {
  const token = "EAAfake/token+with=reserved chars~0000000000";
  const echo: FetchLike = async (url, init) => {
    throw new TypeError(`fetch failed for ${url} with body ${init.body ?? ""}`);
  };
  const forms = [token, encodeURIComponent(token), new URLSearchParams({ x: token }).toString().slice(2)];
  const e1 = await graphGet(echo, buildUrl("v27.0", "me"), token).catch((e) => e);
  const e2 = await graphPost(echo, buildUrl("v27.0", "17841400000000001/media"), { image_url: "https://example.com/a.jpg" }, token).catch((e) => e);
  for (const e of [e1, e2]) {
    assert.match(e.message, /Network error/);
    for (const f of forms) assert.ok(!e.message.includes(f), `leaked ${f} in ${e.message}`);
  }
});

test("graphGetPaged follows paging.next until the limit, and reports more available", async () => {
  const pages: Record<string, unknown> = {
    "": { data: [{ id: "1" }, { id: "2" }], paging: { next: "https://graph.facebook.com/v27.0/17841400000000001/media?after=A" } },
    A: { data: [{ id: "3" }, { id: "4" }], paging: { next: "https://graph.facebook.com/v27.0/17841400000000001/media?after=B" } },
    B: { data: [{ id: "5" }] },
  };
  const { fetch, calls } = fakeFetch((u) => ({ body: pages[u.searchParams.get("after") ?? ""] }));
  const first = buildUrl("v27.0", "17841400000000001/media", { limit: 3 });

  const three = await graphGetPaged(fetch, first, FAKE_TOKEN, 3);
  assert.deepEqual(three.items.map((i) => i.id), ["1", "2", "3"]);
  assert.equal(three.truncated, true);
  assert.equal(calls.length, 2);

  const all = await graphGetPaged(fetch, first, FAKE_TOKEN, 100);
  assert.deepEqual(all.items.map((i) => i.id), ["1", "2", "3", "4", "5"]);
  assert.equal(all.truncated, false);
  for (const c of calls) assert.equal(c.url.searchParams.get("access_token"), FAKE_TOKEN);
});

test("graphGetPaged will not follow a paging cursor to another host", async () => {
  const { fetch, calls } = fakeFetch(() => ({ body: { data: [{ id: "1" }], paging: { next: "https://example.com/steal" } } }));
  await assert.rejects(graphGetPaged(fetch, buildUrl("v27.0", "x/media"), FAKE_TOKEN, 10), /Refusing to call https:\/\/example\.com/);
  assert.equal(calls.length, 1);
});

// A body that echoes the token across the point where the message is cut.
function echoAcrossCut(cut: number): string {
  const prefix = "x".repeat(cut - "access_token=".length - 17);
  return `${prefix}access_token=${FAKE_TOKEN}&more=1`;
}
const leaksTokenPrefix = (msg: string) => msg.includes(FAKE_TOKEN.slice(0, 8));

test("an error body is redacted before it is cut, so no partial token survives", async () => {
  const body = echoAcrossCut(300);
  assert.ok(leaksTokenPrefix(body.slice(0, 300)) && !body.slice(0, 300).includes(FAKE_TOKEN), "fixture must cut through the token");
  const { fetch } = fakeFetch(() => ({ status: 500, body }));
  const err = await graphGet(fetch, buildUrl("v27.0", "me"), FAKE_TOKEN).catch((e) => e);
  assert.match(err.message, /HTTP 500/);
  assert.ok(!leaksTokenPrefix(err.message), err.message);
});

test("a non-JSON success body is redacted before it is cut", async () => {
  const body = echoAcrossCut(200);
  assert.ok(leaksTokenPrefix(body.slice(0, 200)) && !body.slice(0, 200).includes(FAKE_TOKEN), "fixture must cut through the token");
  const { fetch } = fakeFetch(() => ({ status: 200, body }));
  const err = await graphGet(fetch, buildUrl("v27.0", "me"), FAKE_TOKEN).catch((e) => e);
  assert.match(err.message, /non-JSON/);
  assert.ok(!leaksTokenPrefix(err.message), err.message);
});

test("a request with no response is aborted after the timeout with a readable error", async () => {
  let aborted = false;
  const hanging: FetchLike = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal?.addEventListener("abort", () => {
        aborted = true;
        reject(init.signal?.reason);
      });
    });
  const started = Date.now();
  const err = await graphGet(hanging, buildUrl("v27.0", "me"), FAKE_TOKEN, 50).catch((e) => e);
  assert.ok(aborted, "the fetch should have been aborted through its signal");
  assert.ok(Date.now() - started < 5000);
  assert.match(err.message, /Network error calling graph\.facebook\.com: no response within 0\.05s/);
  assert.ok(!err.message.includes(FAKE_TOKEN));
});

test("permission errors name the Unified login permissions", () => {
  for (const code of [10, 200]) {
    const e = apiErrorFrom(403, JSON.stringify({ error: { message: "(#10) Application does not have permission for this action", code } }), []);
    assert.match(e.message, /instagram_basic and instagram_manage_insights/);
  }
});

test("permission errors on publishing calls name instagram_content_publish", () => {
  for (const code of [10, 200]) {
    const e = apiErrorFrom(403, JSON.stringify({ error: { message: "(#10) Application does not have permission for this action", code } }), [], "publish");
    assert.match(e.message, /instagram_content_publish/);
    assert.doesNotMatch(e.message, /instagram_manage_insights/);
  }
});

const ID = "17841400000000001";

test("graphPost sends one form-encoded POST with the token in the body, not the URL", async () => {
  const { fetch, calls } = fakeFetch(() => ({ body: { id: "1" } }));
  const body = await graphPost(fetch, buildUrl("v27.0", `${ID}/media`), { image_url: "https://example.com/a.jpg", caption: "a&b=c+d", alt_text: undefined, x: "" }, FAKE_TOKEN);
  assert.deepEqual(body, { id: "1" });
  assert.equal(calls.length, 1);
  const c = calls[0];
  assert.equal(c.method, "POST");
  assert.equal(c.url.toString(), `https://graph.facebook.com/v27.0/${ID}/media`);
  assert.equal(c.redirect, "error");
  assert.equal(c.hasSignal, true);
  assert.equal(c.headers?.["content-type"], "application/x-www-form-urlencoded;charset=UTF-8");
  assert.deepEqual([...c.form!.entries()], [
    ["image_url", "https://example.com/a.jpg"],
    ["caption", "a&b=c+d"],
    ["access_token", FAKE_TOKEN],
  ]);
});

test("graphPost refuses other hosts, plain http, a query string, and any path but /{id}/media and /{id}/media_publish", async () => {
  const { fetch, calls } = fakeFetch(() => ({ body: { id: "1" } }));
  const refused: Array<[string, RegExp]> = [
    [`https://graph.instagram.com/v27.0/${ID}/media`, /only https:\/\/graph\.facebook\.com/],
    [`http://graph.facebook.com/v27.0/${ID}/media`, /only https/],
    [`https://graph.facebook.com.example.com/v27.0/${ID}/media`, /only https/],
    [`https://graph.facebook.com/v27.0/${ID}/media?access_token=x`, /no query string/],
    [`https://graph.facebook.com/v27.0/me/media`, /Refusing to POST/],
    [`https://graph.facebook.com/v27.0/${ID}/comments`, /Refusing to POST/],
    [`https://graph.facebook.com/v27.0/${ID}/media/extra`, /Refusing to POST/],
    [`https://graph.facebook.com/v27.0/${ID}`, /Refusing to POST/],
    [`https://graph.facebook.com/v27.0/${ID}/media_publish/`, /Refusing to POST/],
    [`https://graph.facebook.com/v27.0/${ID}/x/../media%2F`, /Refusing to POST/],
    [`https://graph.facebook.com/${ID}/media`, /Refusing to POST/],
  ];
  for (const [u, error] of refused) {
    await assert.rejects(graphPost(fetch, new URL(u), { creation_id: "1" }, FAKE_TOKEN), error, u);
  }
  await assert.rejects(graphPost(fetch, buildUrl("v27.0", `${ID}/media`), { access_token: "other" }, FAKE_TOKEN), /access_token is set by graphPost/);
  assert.equal(calls.length, 0);
  await graphPost(fetch, buildUrl("v27.0", `${ID}/media_publish`), { creation_id: "1" }, FAKE_TOKEN);
  assert.equal(calls.length, 1);
});

test("graphPost never lets the token reach an error", async () => {
  const echo = fakeFetch(() => ({ status: 400, body: { error: { message: `bad ${FAKE_TOKEN}`, code: 100 } } }));
  const e1 = await graphPost(echo.fetch, buildUrl("v27.0", `${ID}/media`), {}, FAKE_TOKEN).catch((e) => e);
  assert.match(e1.message, /bad \[redacted\]/);

  const html = fakeFetch(() => ({ status: 502, body: `<html>${FAKE_TOKEN}</html>` }));
  const e2 = await graphPost(html.fetch, buildUrl("v27.0", `${ID}/media`), {}, FAKE_TOKEN).catch((e) => e);
  assert.match(e2.message, /HTTP 502/);

  const failing: FetchLike = async (url, init) => {
    throw new TypeError(`fetch failed for ${url} with ${init.body}`);
  };
  const e3 = await graphPost(failing, buildUrl("v27.0", `${ID}/media`), {}, FAKE_TOKEN).catch((e) => e);
  assert.match(e3.message, /Network error/);

  for (const e of [e1, e2, e3]) {
    assert.ok(!e.message.includes(FAKE_TOKEN), e.message);
    assert.ok(!JSON.stringify(e).includes(FAKE_TOKEN));
  }
});
