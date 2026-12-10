// HTTP access to the Instagram API with Instagram Login (graph.instagram.com).
// Every request this package makes goes through graphGet(): it only issues
// GET requests, and only to https://graph.instagram.com.

export const GRAPH_HOST = "graph.instagram.com";
export const DEFAULT_API_VERSION = "v27.0";

export interface FetchResponseLike {
  ok: boolean;
  status: number;
  text(): Promise<string>;
}

export interface FetchInit {
  method: "GET";
  // A 3xx fails instead of being followed, so a request can't be sent on
  // to another host.
  redirect: "error";
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export type FetchLike = (url: string, init: FetchInit) => Promise<FetchResponseLike>;

export const REQUEST_TIMEOUT_MS = 30_000;

export const REDACTED = "[redacted]";

// Replaces every occurrence of each secret in text. Secrets shorter than 8
// characters are ignored so a stray short value can't mangle normal output.
export function redact(text: string, secrets: Iterable<string | undefined>): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 8) out = out.split(s).join(REDACTED);
  }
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

// Readable hints for Meta error codes. Rate-limit codes per Meta's Graph API
// error reference; the rest are the common causes for this API's calls.
function hintFor(code: number | undefined, subcode: number | undefined, message: string): string | undefined {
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
      return "The access token is invalid or expired. Generate a new token in the Meta App Dashboard, then run `instagram-mcp save-token --slug <slug>` with the token on stdin.";
    case 10:
      return "Permission denied. The token needs the instagram_business_basic and instagram_business_manage_insights permissions.";
    case 100:
      if (/metric|breakdown|period|metric_type|timeframe/i.test(message)) {
        return "A metric, breakdown, period, metric_type or timeframe was rejected. Not every metric supports every option, and media metrics depend on the media type (FEED, REELS, STORY).";
      }
      return "A parameter or field was rejected, or the object id does not exist or is not visible to this token.";
    default:
      if (code !== undefined && code >= 200 && code < 300) {
        return "Permission denied. The token needs the instagram_business_basic and instagram_business_manage_insights permissions.";
      }
      return undefined;
  }
}

// Maps a non-2xx response body to a readable error. Meta returns
// {"error": {"message", "type", "code", "error_subcode", "fbtrace_id"}}.
export function apiErrorFrom(status: number, body: string, secrets: string[]): InstagramApiError {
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
    const hint = hintFor(code, subcode, metaMessage);
    const msg = `Instagram API error (HTTP ${status}${label ? `, ${label}` : ""}): ${metaMessage}${hint ? `\nHint: ${hint}` : ""}`;
    return new InstagramApiError(redact(msg, secrets), status, code, subcode);
  }
  // Redact the whole body before cutting it, so a cut through a token
  // can't leave a partial token behind.
  const snippet = redact(body, secrets).slice(0, 300);
  return new InstagramApiError(`Instagram API error (HTTP ${status}): ${snippet || "empty response body"}`, status);
}

export type Params = Record<string, string | number | undefined>;

// Builds a graph.instagram.com URL. `version` is omitted for unversioned
// endpoints such as refresh_access_token.
export function buildUrl(version: string | undefined, path: string, params: Params = {}): URL {
  const clean = path.replace(/^\/+/, "");
  const url = new URL(`https://${GRAPH_HOST}/${version ? `${version}/` : ""}${clean}`);
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== "") url.searchParams.set(k, String(v));
  }
  return url;
}

// The single request path. Refuses any URL that is not https on
// graph.instagram.com (including paging cursors returned by the API), sets
// the token as the access_token query parameter, and never lets the token
// reach an error message.
export async function graphGet(fetchFn: FetchLike, url: URL, token: string, timeoutMs = REQUEST_TIMEOUT_MS): Promise<any> {
  if (url.protocol !== "https:" || url.host !== GRAPH_HOST) {
    throw new Error(`Refusing to call ${url.protocol}//${url.host}: only https://${GRAPH_HOST} is allowed.`);
  }
  const target = new URL(url.toString());
  target.searchParams.set("access_token", token);

  let res: FetchResponseLike;
  let body: string;
  try {
    res = await fetchFn(target.toString(), { method: "GET", redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
    body = await res.text();
  } catch (e) {
    const name = (e as any)?.name;
    if (name === "TimeoutError" || name === "AbortError") {
      throw new Error(`Network error calling ${GRAPH_HOST}: no response within ${timeoutMs / 1000}s; the request was aborted.`);
    }
    const msg = e instanceof Error ? `${e.message}${(e as any).cause ? ` (${String((e as any).cause)})` : ""}` : String(e);
    throw new Error(redact(`Network error calling ${GRAPH_HOST}: ${msg}`, [token]));
  }
  if (!res.ok) throw apiErrorFrom(res.status, body, [token]);
  try {
    return JSON.parse(body);
  } catch {
    throw new Error(`Unexpected non-JSON response from ${GRAPH_HOST}: ${redact(body, [token]).slice(0, 200)}`);
  }
}

// Follows paging.next cursors until `max` items are collected, there is no
// next page, or `maxPages` pages have been read.
export async function graphGetPaged(
  fetchFn: FetchLike,
  first: URL,
  token: string,
  max: number,
  maxPages = 20
): Promise<{ items: any[]; truncated: boolean }> {
  const items: any[] = [];
  let url: URL | undefined = first;
  let pages = 0;
  while (url && items.length < max && pages < maxPages) {
    const page = await graphGet(fetchFn, url, token);
    pages += 1;
    for (const item of Array.isArray(page?.data) ? page.data : []) {
      if (items.length < max) items.push(item);
    }
    const next = page?.paging?.next;
    url = typeof next === "string" && next ? new URL(next) : undefined;
  }
  return { items, truncated: url !== undefined };
}
