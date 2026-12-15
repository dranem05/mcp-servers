// Input checks for the publishing tools. Each runs before any request, so
// an input Meta would reject (or that could not be sent unchanged) never
// creates a container.

export const CAPTION_MAX = 2200;
export const HASHTAG_MAX = 30;
export const MENTION_MAX = 20;
export const ALT_TEXT_MAX = 1000;

// Time limits for one publish call. MCP clients commonly give up on a
// request after 60 s (the MCP SDK's default request timeout) and send a
// cancel; the whole call finishes within PUBLISH_BUDGET_MS of starting, so
// its result arrives before that. The last PUBLISH_RESERVE_MS are kept for
// the publish request and the read of the published post: media_publish is
// sent only if that much of the budget is left. Every request before it
// gets the smaller of its own cap and the time left before that reserve.
export const PUBLISH_BUDGET_MS = 45_000;
export const PUBLISH_POST_TIMEOUT_MS = 15_000;
export const DETAILS_TIMEOUT_MS = 3_000;
export const PUBLISH_RESERVE_MS = PUBLISH_POST_TIMEOUT_MS + DETAILS_TIMEOUT_MS;
export const ACCOUNT_LOOKUP_TIMEOUT_MS = 5_000;
export const CREATE_TIMEOUT_MS = 10_000;
export const STATUS_TIMEOUT_MS = 5_000;
export const POLL_INTERVAL_MS = 2_000;
// A request is not started with less time than this left for it.
export const MIN_REQUEST_MS = 2_000;

// Tracks one publish call's budget on a monotonic clock (milliseconds).
export class PublishBudget {
  private readonly publishBy: number;
  private readonly end: number;

  constructor(private readonly clock: () => number) {
    const start = clock();
    this.end = start + PUBLISH_BUDGET_MS;
    this.publishBy = this.end - PUBLISH_RESERVE_MS;
  }

  // Milliseconds left before media_publish must have been sent.
  beforePublish(): number {
    return this.publishBy - this.clock();
  }

  // The timeout for a request made before publishing: `capMs`, cut to the
  // time left before the reserve. Undefined when less than MIN_REQUEST_MS
  // is left, meaning the request must not be started. Rounded down to a
  // whole millisecond: the clock returns fractions and AbortSignal.timeout
  // refuses a non-integer delay.
  requestTimeout(capMs: number): number | undefined {
    const left = Math.floor(Math.min(capMs, this.beforePublish()));
    return left >= MIN_REQUEST_MS ? left : undefined;
  }

  // Whether a wait of `ms` still leaves time for a request afterwards.
  canWait(ms: number): boolean {
    return this.beforePublish() - ms >= MIN_REQUEST_MS;
  }

  // Whether the reserve for media_publish is still whole.
  canPublish(): boolean {
    return this.beforePublish() >= 0;
  }

  // Milliseconds left in the whole budget.
  remaining(): number {
    return this.end - this.clock();
  }
}

// Lengths are counted in UTF-16 code units (JavaScript's string length):
// an emoji or other character outside the Basic Multilingual Plane counts
// as 2. That is never fewer than the count in code points or in grapheme
// clusters, so a caption that passes here is within the limit under
// either of those readings.
export function textLength(text: string): number {
  return text.length;
}

// A # or fullwidth ＃ immediately followed by anything other than
// whitespace or another such marker counts as a hashtag; likewise @ and ＠
// for mentions. This counts more than Instagram may (an email address
// counts as a mention, "#1" as a hashtag); over-counting is the safe
// direction for a limit.
export function countHashtags(text: string): number {
  return (text.match(/[#\uFF03](?=[^\s#\uFF03])/g) ?? []).length;
}

export function countMentions(text: string): number {
  return (text.match(/[@\uFF20](?=[^\s@\uFF20])/g) ?? []).length;
}

// An unpaired surrogate can't be encoded as UTF-8, so it would reach Meta
// as a replacement character instead of the text given.
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

export const NOTHING_SENT = "Nothing was sent.";

// Whitespace, control characters and invisible format characters. The
// URL parser silently drops some of these (tabs and newlines anywhere, a
// soft hyphen in the host), so the URL Meta would fetch could differ from
// the one checked here; none belongs in a media URL.
const URL_UNSAFE_CHAR_RE = /[\s\p{Cc}\p{Cf}]/u;

// A URL Meta fetches itself (image_url, video_url, cover_url): https, no
// stray characters, no credentials. This server never fetches it.
export function validatePublicUrl(field: string, value: string): void {
  if (value !== value.trim()) {
    throw new Error(`${field} has leading or trailing whitespace. ${NOTHING_SENT}`);
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${field} is not a valid URL. ${NOTHING_SENT}`);
  }
  if (URL_UNSAFE_CHAR_RE.test(value)) {
    throw new Error(`${field} contains a whitespace or control character (or an invisible format character). ${NOTHING_SENT}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`${field} must be an https URL (got ${parsed.protocol}). ${NOTHING_SENT}`);
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new Error(`${field} contains a user name or password; Meta must be able to fetch it without credentials. ${NOTHING_SENT}`);
  }
}

export function validateImageUrl(imageUrl: string): void {
  validatePublicUrl("image_url", imageUrl);
}

export function assertEncodable(field: string, text: string): void {
  if (LONE_SURROGATE_RE.test(text)) {
    throw new Error(`${field} contains an unpaired surrogate (a broken character) that cannot be sent unchanged. ${NOTHING_SENT}`);
  }
}

export function validateCaption(caption: string): void {
  assertEncodable("caption", caption);
  const length = textLength(caption);
  if (length > CAPTION_MAX) {
    throw new Error(
      `caption is ${length} characters (UTF-16 code units; an emoji counts as 2); the limit is ${CAPTION_MAX}. ${NOTHING_SENT}`
    );
  }
  const hashtags = countHashtags(caption);
  if (hashtags > HASHTAG_MAX) {
    throw new Error(`caption has ${hashtags} hashtags; the limit is ${HASHTAG_MAX}. ${NOTHING_SENT}`);
  }
  const mentions = countMentions(caption);
  if (mentions > MENTION_MAX) {
    throw new Error(
      `caption has ${mentions} @-mentions (an email address counts as one); the limit is ${MENTION_MAX}. ${NOTHING_SENT}`
    );
  }
}

export function validateAltText(altText: string): void {
  assertEncodable("alt_text", altText);
  const length = textLength(altText);
  if (length > ALT_TEXT_MAX) {
    throw new Error(
      `alt_text is ${length} characters (UTF-16 code units; an emoji counts as 2); the limit is ${ALT_TEXT_MAX}. ${NOTHING_SENT}`
    );
  }
}
