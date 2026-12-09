import type { youtube_v3 } from "googleapis";

// The largest page liveChatModerators.list allows (0-50, default 5).
export const MODERATORS_PAGE_SIZE = 50;

// Stops a paging loop that never ends (a server returning the same token
// forever). 200 pages of 50 is 10,000 moderators, well past any real chat.
const MAX_PAGES = 200;

/**
 * The two liveChatModerators calls the removal needs, as a narrow
 * interface so the flow can be exercised without the network.
 */
export interface ModeratorsApi {
  list(params: {
    liveChatId: string;
    part: string[];
    maxResults: number;
    pageToken?: string;
  }): Promise<{ data: youtube_v3.Schema$LiveChatModeratorListResponse }>;
  delete(params: { id: string }): Promise<unknown>;
}

export type RemoveModeratorResult =
  | { removed: true; moderatorId: string; channelId: string; displayName?: string | null; liveChatId: string }
  | { removed: false; channelId: string; liveChatId: string; pagesSearched: number; message: string };

/**
 * Pages through liveChatModerators.list for `liveChatId` and returns the
 * moderator resource whose snippet.moderatorDetails.channelId equals
 * `channelId`, or undefined when no page has one. Also returns how many
 * pages were read.
 */
export async function findModerator(
  api: Pick<ModeratorsApi, "list">,
  liveChatId: string,
  channelId: string
): Promise<{ moderator?: youtube_v3.Schema$LiveChatModerator; pagesSearched: number }> {
  let pageToken: string | undefined;
  const seenTokens = new Set<string>();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const res = await api.list({ liveChatId, part: ["id", "snippet"], maxResults: MODERATORS_PAGE_SIZE, pageToken });
    const match = res.data.items?.find((m) => m.snippet?.moderatorDetails?.channelId === channelId);
    if (match) return { moderator: match, pagesSearched: page };
    const next = res.data.nextPageToken ?? undefined;
    if (!next) return { pagesSearched: page };
    if (seenTokens.has(next)) {
      throw new Error(`liveChatModerators.list returned page token ${next} twice; stopping instead of looping.`);
    }
    seenTokens.add(next);
    pageToken = next;
  }
  throw new Error(`liveChatModerators.list still had more pages after ${MAX_PAGES}; stopping without a match.`);
}

/**
 * Removes `channelId` as a moderator of `liveChatId`. liveChatModerators
 * .delete takes the moderator resource ID, not a channel ID, so this looks
 * the moderator up first and deletes by its ID. When no moderator matches,
 * it returns removed:false and makes no delete call.
 */
export async function removeChatModerator(
  api: ModeratorsApi,
  liveChatId: string,
  channelId: string
): Promise<RemoveModeratorResult> {
  const { moderator, pagesSearched } = await findModerator(api, liveChatId, channelId);
  if (!moderator) {
    return {
      removed: false,
      channelId,
      liveChatId,
      pagesSearched,
      message:
        `Channel ${channelId} is not listed as a moderator of this chat, so nothing was removed. ` +
        "liveChatModerators.list returns standard moderators only; a managing moderator is not listed and must be removed in YouTube Studio.",
    };
  }
  if (!moderator.id) {
    throw new Error(`liveChatModerators.list returned a moderator for channel ${channelId} with no id; cannot delete it.`);
  }
  await api.delete({ id: moderator.id });
  return {
    removed: true,
    moderatorId: moderator.id,
    channelId,
    displayName: moderator.snippet?.moderatorDetails?.displayName,
    liveChatId,
  };
}
