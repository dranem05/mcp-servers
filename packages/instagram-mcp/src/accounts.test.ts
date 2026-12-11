import { test } from "node:test";
import assert from "node:assert/strict";
import { chooseAccount } from "./accounts.js";
import { FAKE_USER_ID, FAKE_USER_ID_2, FAKE_USERNAME, FAKE_USERNAME_2 } from "./testing.js";

const HOW = "pass --account";

test("a choice matches an exact id before any username", () => {
  // The second account's username is the first account's id.
  const accounts = [
    { id: FAKE_USER_ID, username: FAKE_USERNAME },
    { id: FAKE_USER_ID_2, username: FAKE_USER_ID },
  ];
  assert.equal(chooseAccount(accounts, FAKE_USER_ID, HOW).id, FAKE_USER_ID);
  assert.equal(chooseAccount(accounts, ` ${FAKE_USER_ID} `, HOW).id, FAKE_USER_ID);
});

test("a leading @ matches usernames only", () => {
  const accounts = [
    { id: FAKE_USER_ID, username: FAKE_USERNAME },
    { id: FAKE_USER_ID_2, username: FAKE_USER_ID },
  ];
  assert.equal(chooseAccount(accounts, `@${FAKE_USER_ID}`, HOW).id, FAKE_USER_ID_2);
  assert.throws(() => chooseAccount([{ id: FAKE_USER_ID, username: FAKE_USERNAME }], `@${FAKE_USER_ID}`, HOW), /No assigned Instagram account matches/);
});

test("usernames match case-insensitively, with or without @", () => {
  const accounts = [
    { id: FAKE_USER_ID, username: FAKE_USERNAME },
    { id: FAKE_USER_ID_2, username: FAKE_USERNAME_2 },
  ];
  assert.equal(chooseAccount(accounts, FAKE_USERNAME_2.toUpperCase(), HOW).id, FAKE_USER_ID_2);
  assert.equal(chooseAccount(accounts, `@${FAKE_USERNAME_2}`, HOW).id, FAKE_USER_ID_2);
});

test("an id is matched exactly, not by prefix or case-folded username rules", () => {
  assert.throws(() => chooseAccount([{ id: FAKE_USER_ID, username: FAKE_USERNAME }], FAKE_USER_ID.slice(0, -1), HOW), /No assigned Instagram account matches/);
});
