// Input checks for the publishing tools. Each runs before any request, so
// an input Meta would reject (or that could not be sent unchanged) never
// creates a container.

export const CAPTION_MAX = 2200;
export const HASHTAG_MAX = 30;
export const MENTION_MAX = 20;
export const ALT_TEXT_MAX = 1000;

// How long to wait for a new container to finish processing.
export const POLL_INTERVAL_MS = 2_000;
export const POLL_TIMEOUT_MS = 60_000;

// Lengths are counted in UTF-16 code units (JavaScript's string length):
// an emoji or other character outside the Basic Multilingual Plane counts
// as 2. That is never fewer than the code point count, so a caption that
// passes here is within Meta's limit under either reading.
export function textLength(text: string): number {
  return text.length;
}

// A # immediately followed by anything other than whitespace or another #
// counts as a hashtag; likewise @ for mentions. This counts more than
// Instagram may (an email address counts as a mention, "#1" as a hashtag),
// so a caption that passes here is never over Meta's limit.
export function countHashtags(text: string): number {
  return (text.match(/#(?=[^\s#])/g) ?? []).length;
}

export function countMentions(text: string): number {
  return (text.match(/@(?=[^\s@])/g) ?? []).length;
}

// An unpaired surrogate can't be encoded as UTF-8, so it would reach Meta
// as a replacement character instead of the text given.
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const NOTHING_SENT = "Nothing was sent.";

export function validateImageUrl(imageUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(imageUrl);
  } catch {
    throw new Error(`image_url is not a valid URL. ${NOTHING_SENT}`);
  }
  if (parsed.protocol !== "https:") {
    throw new Error(`image_url must be an https URL (got ${parsed.protocol}). ${NOTHING_SENT}`);
  }
  if (imageUrl !== imageUrl.trim()) {
    throw new Error(`image_url has leading or trailing whitespace. ${NOTHING_SENT}`);
  }
}

function assertEncodable(field: string, text: string): void {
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
