// Resolving the Instagram professional account a token can read. With
// Unified login, /me is the business's system user, not the Instagram
// account; the accounts come from /me/assigned_instagram_accounts, and each
// `id` there is the professional account id used in request paths.
import { buildUrl, FetchLike, graphGetPaged } from "./graph.js";

export interface AssignedAccount {
  id: string;
  username?: string;
}

// `pageTimeout` is passed to graphGetPaged: the timeout for each page.
export async function listAssignedAccounts(
  fetchFn: FetchLike,
  apiVersion: string,
  token: string,
  pageTimeout?: () => number
): Promise<AssignedAccount[]> {
  const url = buildUrl(apiVersion, "me/assigned_instagram_accounts", { fields: "id,username" });
  const { items } = await graphGetPaged(fetchFn, url, token, 100, undefined, pageTimeout);
  return items
    .filter((a) => a?.id !== undefined && a?.id !== null && a?.id !== "")
    .map((a) => ({ id: String(a.id), ...(typeof a.username === "string" ? { username: a.username } : {}) }));
}

const describe = (accounts: AssignedAccount[]) => accounts.map((a) => a.username ?? `id ${a.id}`).join(", ");

// Picks the account: the one matching `choice` when given, else the only
// assigned account. A choice is tried as an exact id first, then as a
// case-insensitive username; a leading '@' means username only.
// `howToChoose` says how the caller can pass a choice.
export function chooseAccount(accounts: AssignedAccount[], choice: string | undefined, howToChoose: string): AssignedAccount {
  if (accounts.length === 0) {
    throw new Error(
      "No Instagram professional account is assigned to this token. In the App Dashboard, add the account to the app's Unified login configuration (Generate access tokens > Add account), then generate a new token."
    );
  }
  if (choice !== undefined && choice.trim() !== "") {
    const raw = choice.trim();
    const byId = raw.startsWith("@") ? undefined : accounts.find((a) => a.id === raw);
    const name = raw.replace(/^@/, "").toLowerCase();
    const match = byId ?? accounts.find((a) => a.username?.toLowerCase() === name);
    if (!match) {
      throw new Error(`No assigned Instagram account matches ${JSON.stringify(choice)}. Accounts on this token: ${describe(accounts)}.`);
    }
    return match;
  }
  if (accounts.length > 1) {
    throw new Error(
      `This token can read ${accounts.length} Instagram accounts (${describe(accounts)}); ${howToChoose}.`
    );
  }
  return accounts[0];
}
