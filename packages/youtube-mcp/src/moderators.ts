// A liveChatModerator resource ID, as returned in the `id` of
// liveChatModerators.insert: URL-safe base64 (A-Z, a-z, 0-9, '-' and '_'),
// with the optional '=' padding RFC 4648 allows.
const MODERATOR_ID_RE = /^[A-Za-z0-9_-]+={0,2}$/;

/**
 * Throws unless `moderatorId` looks like a liveChatModerator resource ID.
 * A channel ID is URL-safe base64 too, so this cannot tell one from the
 * other; it catches empty input, @handles, URLs and pasted whitespace.
 */
export function assertModeratorId(moderatorId: string): void {
  if (!MODERATOR_ID_RE.test(moderatorId)) {
    throw new Error(
      `moderatorId must be the id returned by youtube_chat_moderator_add (URL-safe base64 characters only), got ${JSON.stringify(moderatorId)}.`
    );
  }
}
