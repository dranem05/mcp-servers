// Direct HTTP access to the YouTube Data API for the upload tools
// (videos.insert, captions.insert, playlistItems.insert). They use fetch
// rather than the googleapis client so that every request has a timeout cut
// to the call's remaining time, stops when the client cancels the call, and
// can be stubbed in tests. Requests go only to Google API hosts over https,
// and nothing here retries a request.

export const API_BASE = "https://www.googleapis.com";
const ALLOWED_HOSTS = new Set(["www.googleapis.com", "youtube.googleapis.com"]);

export interface HttpResponseLike {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
}

export interface HttpInit {
  method: "GET" | "POST" | "PUT";
  headers: Record<string, string>;
  body?: string | Uint8Array;
  signal: AbortSignal;
  // The resumable protocol answers an incomplete upload with 308, which is
  // not a redirect; a 3xx is handed back instead of being followed.
  redirect: "manual";
}

export type FetchLike = (url: string, init: HttpInit) => Promise<HttpResponseLike>;

export const defaultFetch: FetchLike = (url, init) => fetch(url, init as RequestInit);

// Why a request ended without a response.
export type NoResponseKind = "timeout" | "canceled" | "network";

export class NoResponseError extends Error {
  constructor(readonly kind: NoResponseKind) {
    super(
      kind === "timeout"
        ? "the request timed out before a response arrived"
        : kind === "canceled"
          ? "the call was canceled before a response arrived"
          : "the network connection failed before a response arrived"
    );
    this.name = "NoResponseError";
  }
}

export class YouTubeApiError extends Error {
  constructor(
    readonly status: number,
    readonly reason: string | undefined,
    message: string
  ) {
    super(message);
    this.name = "YouTubeApiError";
  }
}

export function assertGoogleApiUrl(url: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Google returned an upload address that is not a valid URL; nothing more was sent.");
  }
  if (parsed.protocol !== "https:" || !ALLOWED_HOSTS.has(parsed.hostname)) {
    throw new Error(`Refusing to send to ${parsed.protocol}//${parsed.hostname}: only https Google API hosts are allowed.`);
  }
  return parsed;
}

/**
 * Sends one request with a timeout of `timeoutMs` (whole milliseconds, as
 * AbortSignal.timeout requires) that also ends when `signal` aborts. A
 * request that gets no response throws NoResponseError, saying whether it
 * timed out, was canceled, or failed on the network; the error never
 * carries the URL or headers.
 */
export async function send(
  fetchFn: FetchLike,
  url: string,
  init: Omit<HttpInit, "signal" | "redirect">,
  timeoutMs: number,
  signal: AbortSignal
): Promise<HttpResponseLike> {
  assertGoogleApiUrl(url);
  if (signal.aborted) throw new NoResponseError("canceled");
  const timeout = AbortSignal.timeout(Math.floor(timeoutMs));
  try {
    return await fetchFn(url, { ...init, signal: AbortSignal.any([signal, timeout]), redirect: "manual" });
  } catch {
    if (signal.aborted) throw new NoResponseError("canceled");
    if (timeout.aborted) throw new NoResponseError("timeout");
    throw new NoResponseError("network");
  }
}

// Builds an error from a non-success response, using the message and reason
// from Google's error body when it has them. The body text is cut short and
// passed through redaction by the caller's result path like everything else.
export async function apiError(res: HttpResponseLike, action: string): Promise<YouTubeApiError> {
  let reason: string | undefined;
  let detail = "";
  try {
    const body = JSON.parse(await res.text());
    const err = body?.error;
    reason = typeof err?.errors?.[0]?.reason === "string" ? err.errors[0].reason : undefined;
    detail = typeof err?.message === "string" ? err.message : "";
  } catch {
    // Not JSON; the status alone is reported.
  }
  const why = [reason, detail.slice(0, 300)].filter(Boolean).join(": ");
  return new YouTubeApiError(res.status, reason, `${action} failed with HTTP ${res.status}${why ? ` (${why})` : ""}.`);
}

export async function readJson(res: HttpResponseLike): Promise<any> {
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export const REDACTED = "[redacted]";

/**
 * Removes secrets from text bound for a tool result: each known secret
 * (access tokens, upload session URIs) as given and percent-encoded, plus
 * any bearer credential or upload_id value by pattern, in case one reached
 * the text in a form not on the list. Secrets shorter than 8 characters are
 * ignored so a stray short value can't mangle normal output.
 */
export function redact(text: string, secrets: Iterable<string | undefined>): string {
  const forms = new Set<string>();
  for (const s of secrets) {
    if (s && s.length >= 8) {
      forms.add(s);
      forms.add(encodeURIComponent(s));
    }
  }
  let out = text;
  for (const f of [...forms].sort((a, b) => b.length - a.length)) out = out.split(f).join(REDACTED);
  return out
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, `$1${REDACTED}`)
    .replace(/(upload_id(?:=|%3D))[^&\s"'\\]+/gi, `$1${REDACTED}`);
}
