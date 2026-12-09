import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { findModerator, ModeratorsApi, MODERATORS_PAGE_SIZE, removeChatModerator } from "./moderators.js";

// Two pages of a liveChatModerators.list(part=id,snippet) response in the
// documented shape, with made-up IDs: page 1 links to page 2 through
// nextPageToken, and page 2 is the last.
const here = dirname(fileURLToPath(import.meta.url));
const fixturePath = join(here, "..", "src", "__fixtures__", "live-chat-moderators-list-pages.json");
const pages = JSON.parse(readFileSync(fixturePath, "utf-8")).pages;

const CHAT = "PLACEHOLDER_LIVE_CHAT_ID_READY";
const ON_PAGE_1 = "UCbbbbbbbbbbbbbbbbbbbbbb";
const ON_PAGE_2 = "UCdddddddddddddddddddddd";
const NOT_LISTED = "UCeeeeeeeeeeeeeeeeeeeeee";

// A fake API serving the fixture pages by token and recording every call.
function fakeApi(servedPages = pages) {
  const listCalls: Array<Record<string, unknown>> = [];
  const deleteCalls: Array<{ id: string }> = [];
  const api: ModeratorsApi = {
    async list(params) {
      listCalls.push({ ...params });
      const index = params.pageToken === undefined ? 0 : Number(params.pageToken.replace("PLACEHOLDER_PAGE_TOKEN_", "")) - 1;
      const page = servedPages[index];
      if (!page) throw new Error(`fake: no page for token ${params.pageToken}`);
      return { data: page };
    },
    async delete(params) {
      deleteCalls.push(params);
      return {};
    },
  };
  return { api, listCalls, deleteCalls };
}

test("a moderator on page 1 is deleted by its moderator ID after one list call", async () => {
  const { api, listCalls, deleteCalls } = fakeApi();
  const result = await removeChatModerator(api, CHAT, ON_PAGE_1);
  assert.deepEqual(result, {
    removed: true,
    moderatorId: "PLACEHOLDER_MODERATOR_ID_1",
    channelId: ON_PAGE_1,
    displayName: "Placeholder Moderator One",
    liveChatId: CHAT,
  });
  assert.equal(listCalls.length, 1);
  assert.deepEqual(deleteCalls, [{ id: "PLACEHOLDER_MODERATOR_ID_1" }]);
});

test("pagination: a moderator on page 2 is found by following nextPageToken", async () => {
  const { api, listCalls, deleteCalls } = fakeApi();
  const result = await removeChatModerator(api, CHAT, ON_PAGE_2);
  assert.equal(result.removed, true);
  assert.deepEqual(deleteCalls, [{ id: "PLACEHOLDER_MODERATOR_ID_3" }]);
  assert.equal(listCalls.length, 2);
  assert.equal(listCalls[0].pageToken, undefined);
  assert.equal(listCalls[1].pageToken, "PLACEHOLDER_PAGE_TOKEN_2");
  for (const call of listCalls) {
    assert.equal(call.liveChatId, CHAT);
    assert.equal(call.maxResults, MODERATORS_PAGE_SIZE);
    assert.deepEqual(call.part, ["id", "snippet"]);
  }
});

test("no match: every page is searched, removed:false is returned, and no delete call is made", async () => {
  const { api, listCalls, deleteCalls } = fakeApi();
  const result = await removeChatModerator(api, CHAT, NOT_LISTED);
  assert.equal(result.removed, false);
  assert.equal(deleteCalls.length, 0, "no delete call on the no-match path");
  assert.equal(listCalls.length, 2, "both pages searched before giving up");
  if (result.removed === false) {
    assert.equal(result.pagesSearched, 2);
    assert.match(result.message, /not listed as a moderator/);
    assert.match(result.message, /managing moderator/);
  }
});

test("matching is on the exact channel ID, not a prefix or case-insensitive match", async () => {
  const { api, deleteCalls } = fakeApi();
  const result = await removeChatModerator(api, CHAT, ON_PAGE_1.toUpperCase());
  assert.equal(result.removed, false);
  assert.equal(deleteCalls.length, 0);
});

test("an empty moderator list returns removed:false with no delete call", async () => {
  const { api, deleteCalls } = fakeApi([{ kind: "youtube#liveChatModeratorListResponse", items: [] }]);
  const result = await removeChatModerator(api, CHAT, ON_PAGE_1);
  assert.equal(result.removed, false);
  assert.equal(deleteCalls.length, 0);
});

test("a repeated page token stops the loop with an error and no delete call", async () => {
  const looping = [{ ...pages[0], items: [] }, { ...pages[1], items: [], nextPageToken: "PLACEHOLDER_PAGE_TOKEN_2" }];
  const { api, deleteCalls } = fakeApi(looping);
  await assert.rejects(() => removeChatModerator(api, CHAT, NOT_LISTED), /page token PLACEHOLDER_PAGE_TOKEN_2 twice/);
  assert.equal(deleteCalls.length, 0);
});

test("a matched moderator with no id is an error, not a delete with an undefined id", async () => {
  const noId = [{ ...pages[0], nextPageToken: undefined, items: [{ ...pages[0].items[0], id: undefined }] }];
  const { api, deleteCalls } = fakeApi(noId);
  await assert.rejects(() => removeChatModerator(api, CHAT, ON_PAGE_1), /with no id/);
  assert.equal(deleteCalls.length, 0);
});

test("findModerator reports pages searched", async () => {
  const { api } = fakeApi();
  assert.equal((await findModerator(api, CHAT, ON_PAGE_1)).pagesSearched, 1);
  assert.equal((await findModerator(api, CHAT, NOT_LISTED)).pagesSearched, 2);
});
