// HTTP access to the Instagram API with Unified Login. Every request this
// package makes goes through one of the helpers below, and only to two
// hosts: https://graph.facebook.com (graphGet, graphPost, graphPostComment)
// and https://rupload.facebook.com (ruploadPost, for sending a Reel's video
// bytes). graphPost() is limited to the two publishing endpoints,
// /{id}/media and /{id}/media_publish; graphPostComment() to
// /{id}/comments; ruploadPost() to /ig-api-upload/{version}/{id}. No helper
// retries a request, and none takes a URL from a caller or a response for
// another host.

export const GRAPH_HOST = "graph.facebook.com";
export const RUPLOAD_HOST = "rupload.facebook.com";
export const DEFAULT_API_VERSION = "v27.0";

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface FetchInit {
  method: "GET" | "POST";
  // A 3xx fails instead of being followed, so a request can't be sent on
  // to another host.
  redirect: "error";
  signal?: AbortSignal;
  headers?: Record<string, string>;
  // Form-encoded text for graph.facebook.com; raw video bytes for
  // rupload.facebook.com.
  body?: string | Uint8Array<ArrayBuffer>;
}

export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponseLike>;

export const REQUEST_TIMEOUT_MS = 30_000;

export const REDACTED = "[redacted]";

// Replaces every occurrence of each secret in text, as given and in the
// two encodings a request carries it in: percent-encoded
// (encodeURIComponent) and form-encoded (application/x-www-form-urlencoded,
// as URLSearchParams writes a query string or POST body). Secrets shorter
// than 8 characters are ignored so a stray short value can't mangle normal
// output.
export function redact(text: string, secrets: Iterable<string | undefined>): string {
  const forms = new Set<string>();
  for (const s of secrets) {
    if (s && s.length >= 8) {
      forms.add(s);
      forms.add(encodeURIComponent(s));
      forms.add(new URLSearchParams({ s }).toString().slice(2));
    }
  }
  // Longest first, so no form is cut through by a shorter one.
  let out = text;
  for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.split(f).join(REDACTED);
  return out;
}

export class InstagramApiError extends Error {
  readonly status: number;
  readonly code?: number;
  readonly subcode?: number;
  constructor(message: string, status: number, code?: number, subcode?: number) {
    super(message);
    this.name = "InstagramApiError";
    this.status = status;
    this.code = code;
    this.subcode = subcode;
  }
}

// Which permissions a denied call needed: the read tools', publishing's or
// commenting's.
export type CallScope = "read" | "publish" | "comment" | "read_comments";

const PERMISSION_HINT: Record<CallScope, string> = {
  read: "Permission denied. The token needs the instagram_basic and instagram_manage_insights permissions.",
  publish:
    "Permission denied. Publishing needs the instagram_content_publish permission (with instagram_basic). Add it to the Unified login configuration and generate a new token.",
  comment:
    "Permission denied. Commenting needs the instagram_manage_comments permission (with instagram_basic). Add it to the Unified login configuration and generate a new token.",
  read_comments:
    "Permission denied. Reading comments needs the instagram_manage_comments permission (with instagram_basic). Add it to the Unified login configuration and generate a new token.",
};

// Readable hints for Meta error codes. Rate-limit codes per Meta's Graph API
// error reference; the rest are the common causes for this API's calls.
function hintFor(code: number | undefined, subcode: number | undefined, message: string, scope: CallScope): string | undefined {
  switch (code) {
    case 4:
      return "Rate limited: the app has made too many calls. Wait a while (typically up to an hour) and retry.";
    case 17:
      return "Rate limited: this account has made too many calls. Wait a while (typically up to an hour) and retry.";
    case 32:
      return "Rate limited: too many calls for this account or page. Wait a while and retry.";
    case 613:
      return "Rate limited: too many calls within the last hour. Wait and retry.";
    case 190:
      return "The access token is invalid or expired. Generate a new token in the Meta App Dashboard (your app's Unified login configuration > Generate access tokens > Generate token) and save it with instagram-mcp save-token.";
    case 10:
      return PERMISSION_HINT[scope];
    case 100:
      if (/metric|breakdown|period|metric_type|timeframe/i.test(message)) {
        return "A metric, breakdown, period, metric_type or timeframe was rejected. Not every metric supports every option, and media metrics depend on the media type (FEED, REELS, STORY).";
      }
      return "A parameter or field was rejected, or the object id does not exist or is not visible to this token.";
    default:
      if (code !== undefined && code >= 200 && code < 300) {
        return PERMISSION_HINT[scope];
      }
      return undefined;
  }
}

// Maps a non-2xx response body to a readable error. Meta returns
// {"error": {"message", "type", "code", "error_subcode", "fbtrace_id"}}.
export function apiErrorFrom(status: number, body: string, secrets: string[], scope: CallScope = "read"): InstagramApiError {
  let parsed: any;
  try {
    parsed = JSON.parse(body);
  } catch {
    parsed = undefined;
  }
  const err = parsed?.error;
  if (err && typeof err === "object") {
    const code = typeof err.code === "number" ? err.code : undefined;
    const subcode = typeof err.error_subcode === "number" ? err.error_subcode : undefined;
    const metaMessage = String(err.error_user_msg || err.message || "unknown error");
    const label = [code !== undefined ? `code ${code}` : undefined, subcode !== undefined ? `subcode ${subcode}` : undefined]
      .filter(Boolean)
      .join(", ");
    const hint = hintFor(code, subcode, metaMessage, scope);
    const msg = `Instagram API error (HTTP ${status}${label ? `, ${label}` : ""}): ${metaMessage}${hint ? `\nHint: ${hint}` : ""}`;
    return new InstagramApiError(redact(msg, secrets), status, code, subcode);
  }
  // rupload.facebook.com reports a failed upload as
  // {"debug_info": {"retriable", "type", "message"}}.
  const info = parsed?.debug_info;
  if (info && typeof info === "object") {
    const type = typeof info.type === "string" ? info.type : "unknown error";
    const detail = typeof info.message === "string" ? `: ${info.message}` : "";
    const retriable = typeof info.retriable === "boolean" ? ` (retriable: ${info.retriable})` : "";
    return new InstagramApiError(redact(`Instagram upload error (HTTP ${status}): ${type}${detail}${retriable}`.slice(0, 500), secrets), status);
  }
  // Redact the whole body before cutting it, so a cut through a token
  // can't leave a partial token behind.
  const snippet = redact(body, secrets).slice(0, 300);
  return new InstagramApiError(`Instagram API error (HTTP ${status}): ${snippet || "empty response body"}`, status);
}

export type Params = Record<string, string | number | undefined>;

export function buildUrl(version: string, path: string, params: Params = {}): URL {
  const clean = path.replace(/^\/+/, "");
  const url = new URL(`https://${GRAPH_HOST}/${version}/${clean}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  return url;
}

function assertGraphHost(url: URL): void {
  if (url.protocol !== "https:" || url.host !== GRAPH_HOST) {
    throw new Error(`Refusing to call ${url.protocol}//${url.host}: only https://${GRAPH_HOST} is allowed.`);
  }
}

// Thrown when a request is aborted because the caller canceled it, as
// opposed to its own timeout.
export class RequestCanceledError extends Error {
  constructor(host: string) {
    super(`The request to ${host} was canceled before a response arrived.`);
    this.name = "RequestCanceledError";
  }
}

// Thrown when a request gets no response within its own timeout.
export class RequestTimedOutError extends Error {
  constructor(host: string, timeoutMs: number) {
    super(`Network error calling ${host}: no response within ${timeoutMs / 1000}s; the request was aborted.`);
    this.name = "RequestTimedOutError";
  }
}

// Sends one request and parses the JSON body. A network error, a non-2xx
// status and a non-JSON body each throw, with the token redacted from the
// message. `cancel`, when given, aborts the request too. Never retries.
async function send(
  fetchFn: FetchLike,
  target: string,
  init: Omit<FetchInit, "redirect" | "signal">,
  token: string,
  timeoutMs: number,
  scope: CallScope,
  cancel?: AbortSignal
): Promise<any> {
  const host = new URL(target).host;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = cancel ? AbortSignal.any([timeout, cancel]) : timeout;
  let res: FetchResponseLike;
  let body: string;
  try {
    res = await fetchFn(target, { ...init, redirect: "error", signal });
    body = await res.text();
  } catch (e) {
    if (cancel?.aborted && !timeout.aborted) throw new RequestCanceledError(host);
    const name = (e as any)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new RequestTimedOutError(host, timeoutMs);
    }
    const msg = e instanceof Error ? `${e.message}${(e as any).cause ? ` (${String((e as any).cause)})` : ""}` : String(e);
    throw new Error(redact(`Network error calling ${host}: ${msg}`, [token]));
  }
  if (!res.ok) throw apiErrorFrom(res.status, body, [token], scope);
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`Unexpected non-JSON response from ${host}: ${redact(body, [token]).slice(0, 200)}`);
  }
}

// The read path. Refuses any URL that is not https on graph.facebook.com
// (including paging cursors returned by the API), sets the token as the
// access_token query parameter, and never lets the token reach an error
// message. `scope` picks the permission hint for a denied call.
export async function graphGet(
  fetchFn: FetchLike,
  url: URL,
  token: string,
  timeoutMs = REQUEST_TIMEOUT_MS,
  scope: CallScope = "read"
): Promise<any> {
  assertGraphHost(url);
  const target = new URL(url.toString());
  target.searchParams.set("access_token", token);
  return send(fetchFn, target.toString(), { method: "GET" }, token, timeoutMs, scope);
}

// The only paths a POST may go to: /{version}/{numeric id}/media (create a
// container) and /{version}/{numeric id}/media_publish (publish it).
const POST_PATH_RE = /^\/v\d+(?:\.\d+)?\/\d+\/(?:media|media_publish)$/;
const COMMENT_PATH_RE = /^\/v\d+(?:\.\d+)?\/\d+\/comments$/;

// Sends params and the token form-encoded in the body of one POST to a
// path matching `pathRe`, so nothing but the path is in the URL.
async function postForm(
  fetchFn: FetchLike,
  url: URL,
  params: Params,
  token: string,
  timeoutMs: number,
  pathRe: RegExp,
  allowed: string,
  scope: CallScope
): Promise<any> {
  assertGraphHost(url);
  if (url.search !== "" || !pathRe.test(url.pathname)) {
    throw new Error(`Refusing to POST to ${url.pathname}${url.search}: only ${allowed} allowed, with no query string.`);
  }
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (k === "access_token") throw new Error("access_token is set by graphPost, not passed as a parameter.");
    if (v !== undefined && v !== "") form.set(k, String(v));
  }
  form.set("access_token", token);
  return send(
    fetchFn,
    url.toString(),
    { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded;charset=UTF-8" }, body: form.toString() },
    token,
    timeoutMs,
    scope
  );
}

// The publishing path. Same host check and redaction as graphGet; refuses
// any other path and any query string, and sends params and the token
// form-encoded in the request body, so nothing but the path is in the URL.
// Sends exactly one request: a caller that sees an error must not assume
// the request had no effect.
export async function graphPost(
  fetchFn: FetchLike,
  url: URL,
  params: Params,
  token: string,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<any> {
  return postForm(fetchFn, url, params, token, timeoutMs, POST_PATH_RE, "/{id}/media and /{id}/media_publish are", "publish");
}

// Posts one comment: a form-encoded POST to /{version}/{numeric id}/comments
// and nowhere else, with the same checks as graphPost.
export async function graphPostComment(
  fetchFn: FetchLike,
  url: URL,
  message: string,
  token: string,
  timeoutMs = REQUEST_TIMEOUT_MS
): Promise<any> {
  return postForm(fetchFn, url, { message }, token, timeoutMs, COMMENT_PATH_RE, "/{id}/comments is", "comment");
}

const VERSION_RE = /^v\d+(?:\.\d+)?$/;
const RUPLOAD_PATH_RE = /^\/ig-api-upload\/v\d+(?:\.\d+)?\/\d+$/;

// The upload URL for a container, built here from the API version and the
// numeric container id. The `uri` Meta returns when creating the container
// is never used as a request target.
export function ruploadUrl(version: string, containerId: string): URL {
  if (!VERSION_RE.test(version)) throw new Error(`Refusing to build an upload URL for API version ${JSON.stringify(version)}.`);
  if (!/^\d+$/.test(containerId)) throw new Error("Refusing to build an upload URL for a container id that is not numeric.");
  return new URL(`https://${RUPLOAD_HOST}/ig-api-upload/${version}/${containerId}`);
}

// Sends video bytes for a resumable-upload container: one POST to
// https://rupload.facebook.com/ig-api-upload/{version}/{numeric id}, with
// the token in the Authorization header (rupload's documented form), the
// byte `offset` the body starts at and the whole `fileSize`. The body must
// run from `offset` to the end of the file. Refuses any other host, port,
// path, query, fragment or embedded credentials; same redaction and no
// redirects, like every other request. `cancel` aborts the request.
export async function ruploadPost(
  fetchFn: FetchLike,
  url: URL,
  bytes: Uint8Array<ArrayBuffer>,
  offset: number,
  fileSize: number,
  token: string,
  timeoutMs: number,
  cancel?: AbortSignal
): Promise<any> {
  if (url.protocol !== "https:" || url.host !== RUPLOAD_HOST || url.username !== "" || url.password !== "") {
    throw new Error(`Refusing to upload to ${url.protocol}//${url.host}: only https://${RUPLOAD_HOST} is allowed.`);
  }
  if (url.search !== "" || url.hash !== "" || !RUPLOAD_PATH_RE.test(url.pathname)) {
    throw new Error(`Refusing to upload to ${url.pathname}${url.search}: only /ig-api-upload/{version}/{id} is allowed, with no query string.`);
  }
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(fileSize) || offset + bytes.length !== fileSize) {
    throw new Error("Refusing to upload: the body must run from offset to the end of the file.");
  }
  return send(
    fetchFn,
    url.toString(),
    {
      method: "POST",
      headers: {
        authorization: `OAuth ${token}`,
        offset: String(offset),
        file_size: String(fileSize),
        "content-type": "application/octet-stream",
      },
      body: bytes,
    },
    token,
    timeoutMs,
    "publish",
    cancel
  );
}

// Follows paging.next cursors until `max` items are collected, there is no
// next page, or `maxPages` pages have been read. `truncated` is true when
// more items exist than were returned: a next page, or items of the last
// page read that did not fit under `max`. `pageTimeout` gives each
// page request's timeout when it is about to be sent, so a caller with a
// deadline can shrink it (or throw to stop).
export async function graphGetPaged(
  fetchFn: FetchLike,
  first: URL,
  token: string,
  max: number,
  maxPages = 20,
  pageTimeout: () => number = () => REQUEST_TIMEOUT_MS,
  scope: CallScope = "read"
): Promise<{ items: any[]; truncated: boolean }> {
  const items: any[] = [];
  let url: URL | undefined = first;
  let pages = 0;
  let dropped = false;
  while (url && items.length < max && pages < maxPages) {
    const page = await graphGet(fetchFn, url, token, pageTimeout(), scope);
    pages += 1;
    for (const item of Array.isArray(page?.data) ? page.data : []) {
      if (items.length < max) items.push(item);
      else dropped = true;
    }
    const next = page?.paging?.next;
    url = typeof next === "string" && next ? new URL(next) : undefined;
  }
  return { items, truncated: url !== undefined || dropped };
}
