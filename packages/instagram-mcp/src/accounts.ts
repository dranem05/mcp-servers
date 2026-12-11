// Resolving the Instagram professional account a token can read. With
// Unified login, /me is the business's system user, not the Instagram
// account; the accounts come from /me/assigned_instagram_accounts, and each
// `id` there is the professional account id used in request paths.
import { buildUrl, FetchLike, graphGetPaged } from "./graph.js";

export interface AssignedAccount {
  id: string;
  username?: string;
}

export async function listAssignedAccounts(fetchFn: FetchLike, apiVersion: string, token: string): Promise<AssignedAccount[]> {
  const url = buildUrl(apiVersion, "me/assigned_instagram_accounts", { fields: "id,username" });
  const { items } = await graphGetPaged(fetchFn, url, token, 100);
  return items
    .filter((a) => a?.id !== undefined && a?.id !== null && a?.id !== "")
    .map((a) => ({ id: String(a.id), ...(typeof a.username === "string" ? { username: a.username } : {}) }));
}

const describe = (accounts: AssignedAccount[]) => accounts.map((a) => a.username ?? `id ${a.id}`).join(", ");

// Picks the account: the one matching `choice` (a username, with or without
// '@', or an id) when given, else the only assigned account. `howToChoose`
// says how the caller can pass a choice.
export function chooseAccount(accounts: AssignedAccount[], choice: string | undefined, howToChoose: string): AssignedAccount {
  if (accounts.length === 0) {
    throw new Error(
      "No Instagram professional account is assigned to this token. In the App Dashboard, add the account to the app's Unified login configuration (Generate access tokens > Add account), then generate a new token."
    );
  }
  if (choice !== undefined && choice.trim() !== "") {
    const want = choice.trim().replace(/^@/, "").toLowerCase();
    const match = accounts.find((a) => a.id === want || a.username?.toLowerCase() === want);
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
