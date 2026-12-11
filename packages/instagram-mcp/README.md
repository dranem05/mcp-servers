# @dranem05/instagram-mcp

Read-only MCP server for Instagram professional accounts (Business or
Creator), using the
[Instagram API with Unified Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started)
on `graph.facebook.com`: account stats, recent media, live stories,
media and account insights, and weekly Monday-based totals.

Every request is a GET to `https://graph.facebook.com`. The server has no
tool that posts, edits, comments or deletes. Redirects are not followed,
and a request with no response after 30 seconds is aborted. Tool errors
come back flagged `isError`.

## Tools

| Tool | What it does |
|---|---|
| `instagram_account` | user_id, username, followers_count and media_count for the account the token reads, plus when the stored token expires (`null` when no expiry is known). Also the quickest "which account am I reading?" check. |
| `instagram_recent_media` | Recent posts and reels, newest first: id, permalink, timestamp, media_type, media_product_type and caption (truncated to 200 characters). Params: `since`, `until` (YYYY-MM-DD, ISO 8601 with a timezone, or unix seconds), `limit` (default 10, max 100), `include_caption` (default true). Follows the API's paging cursors. Stories are not in this list. |
| `instagram_stories` | Stories live right now (stories last 24 hours): id, permalink when present, timestamp, media_type. |
| `instagram_media_insights` | Insights for one post, reel or story. Params: `media_id`, `metrics` (optional). It first reads the media's `owner` and refuses media that belongs to a different account than the one this server reads (a token can read every account assigned to it); when Meta returns no owner, the result carries a warning that ownership could not be checked. With no metrics, it uses the media's `media_product_type` and requests a default set: `views, reach, likes, comments, shares, saved, total_interactions` for FEED and REELS (and when the type is unknown), `views, reach, replies, shares, total_interactions` for STORY. |
| `instagram_account_insights` | Thin passthrough to `/{ig-user-id}/insights`: `metrics` (array), `period` (default `day`), `metric_type` (`total_value` or `time_series`), `since`, `until`, `breakdown`, `timeframe`. Returns Meta's `data` plus a `totals` map, and a follows/unfollows split when you ask for `follows_and_unfollows` with `breakdown: "follow_type"`. |
| `instagram_weekly_metrics` | Totals for a Monday-based range: `views, total_interactions, likes, comments, shares, saves`, plus `follows`, `unfollows` and `net`. Params: `startMonday` (must be a Monday), `endDate` (optional, inclusive; defaults to that week's Sunday, or yesterday if the week is not over). |

### Why the weekly tool leaves out reach

`reach` and `accounts_engaged` count unique accounts. The same account
reached on Monday and on Tuesday is one account for the week, so adding up
daily values overcounts, and a range total is not comparable from week to
week the way a sum is. `instagram_weekly_metrics` only returns metrics
whose range total is a plain sum of activity. If you need reach, ask
`instagram_account_insights` for it over the exact range you care about,
and treat it as its own number.

### Metrics

Account metrics (period `day`): `accounts_engaged`, `comments`,
`follows_and_unfollows` (breakdown `follow_type`), `likes`,
`profile_links_taps`, `reach`, `replies`, `reposts`, `saves`, `shares`,
`total_interactions`, `views`. Demographics (period `lifetime`, with a
`timeframe` and a `breakdown`): `follower_demographics`,
`engaged_audience_demographics`.

Media metrics: `views`, `reach`, `likes`, `comments`, `shares`, `saved`,
`total_interactions`, `follows`, `profile_visits`, `profile_activity`,
`reposts`; stories also have `navigation`, `replies`, `link_clicks`; reels
also have `ig_reels_avg_watch_time`, `reels_skip_rate`. Which metrics apply
depends on the media type, and asking for one that does not apply makes
Meta reject the whole request. The error comes back with Meta's message
and a hint.

`impressions` is deprecated by Meta. Both insights tools refuse it before
calling the API; use `views`.

## Setup

### 1. Meta app, configuration and token

You need an Instagram professional account (Business or Creator) and a
Meta Business app **owned by a business portfolio**. A Facebook Page is not
required.

1. In the [Meta App Dashboard](https://developers.facebook.com/apps), open
   your app and go to **Use cases > Manage messaging & content on
   Instagram > Customize > API setup with Unified login**. (It may also
   appear in the sidebar under Instagram.)
2. **Create new configuration.** Keep `instagram_basic`, add
   `instagram_manage_insights`, and remove the other permissions; this
   server only reads.
   - `instagram_basic`: profile and media.
   - `instagram_manage_insights`: account and media insights.
3. Choose the **token expiration**. "Never" is one of the options. Note
   the date if you pick one that expires.
4. **Use this configuration.** It asks for a redirect URL, which must be
   HTTPS.
5. Under **Generate access tokens**, click **Add account** and sign in to
   the Instagram account. If Instagram shows a tester invite, accept it on
   Instagram's website: Settings > Website permissions > Apps and websites
   > Tester Invites.
6. Click **Generate token**. The token is a Business Integration System
   User access token that belongs to the business portfolio, not to the
   person who logged in. **It is shown once**: store it in a password
   manager.

### 2. Save the token

Build the package (below), then pipe the token in from the clipboard, so it
never appears in your shell history:

```bash
pbpaste | instagram-mcp save-token --slug mine
# token that expires: add --expires-at with the date the configuration gave it
pbpaste | instagram-mcp save-token --slug mine --expires-at 2027-03-06
# or: pbpaste | node /path/to/instagram-mcp/dist/index.js save-token --slug mine
```

On Linux, use `xclip -o -selection clipboard` or `wl-paste` in place of
`pbpaste`. Running `save-token` with no pipe lets you paste the token and
press Ctrl-D.

`save-token` checks the token by calling
`/me/assigned_instagram_accounts?fields=id,username`. With Unified login,
`/me` is the business's system user, not the Instagram account; each
assigned account's `id` is the professional account id the tools use.

- **One account:** it is recorded.
- **Several:** pass `--account <username-or-id>` to choose; the error
  lists the usernames. The value is matched as an exact id first, then as
  a case-insensitive username; a leading `@` means username only.
- **None:** the account is not assigned to this app's configuration; add
  it under Generate access tokens > Add account and generate a new token.

`--expires-at` takes `YYYY-MM-DD` (the end of that day, 23:59:59 UTC, so
today's date is accepted) or an ISO 8601 date-time with a timezone. Leave
it out for a token that never expires. In the credentials file,
`expires_at` must be an ISO 8601 date-time with a timezone, or `null`.

It writes `~/.config/instagram-mcp/instagram-<slug>-credentials.json` with
mode 0600:

```json
{
  "access_token": "...",
  "obtained_at": "2026-01-05T12:00:00.000Z",
  "expires_at": null,
  "user_id": "17841400000000001",
  "username": "example_account"
}
```

and prints only the username and the expiry. The slug is any name you
choose from letters, digits, `_` and `-`; it lets one machine hold tokens
for several accounts. Pass `--token-dir <dir>` to use another directory.

### 3. Build and run

Not published to npm; build from source:

```bash
git clone https://github.com/dranem05/mcp-servers.git
cd mcp-servers/packages/instagram-mcp
npm install && npm run build
```

Or grab just this package:

```bash
npx degit dranem05/mcp-servers/packages/instagram-mcp instagram-mcp
cd instagram-mcp && npm install && npm run build
```

Register with your MCP client (Claude Code shown):

```json
{
  "mcpServers": {
    "instagram": {
      "command": "node",
      "args": ["/path/to/instagram-mcp/dist/index.js", "--slug", "mine"]
    }
  }
}
```

Options: `--token-dir <dir>` (default `~/.config/instagram-mcp`) and
`--api-version <version>` (default `v27.0`). The server starts before a
token has been saved; tool calls report what is missing and the command
that fixes it. The credentials file is read on each call, so a newly saved
token takes effect without a restart. If the file has no `user_id`, the
server looks the account up the same way `save-token` does, and asks you
to re-run `save-token --account` when the token can read several. If a
call on the recorded account id fails with Meta's code 100, the error adds
that the account may no longer be assigned to this token, with the
`save-token` command to pick an assigned one.

## Token expiry

Whether the token expires depends on the expiration chosen in the Unified
login configuration. The server does not refresh tokens.

- **`expires_at` is null:** no expiry checks.
- **Fewer than 14 days left:** tools still work, and each result carries a
  `warnings` entry with the date and the steps to replace the token.
- **Past `expires_at`:** tool calls return an error: generate a new token
  in the App Dashboard and run `save-token` again.
- **Meta rejects the token** (error code 190) at any time: the error says
  the token is invalid or expired, and gives the `save-token` command.

While the current token has an `expires_at`, every suggested `save-token`
command includes `--expires-at <new expiry date>`: without it the new token
would be saved with no known expiry, and these checks would stop.

The token is never written to a tool result, an error or a log line; any
echo of it in an API response or error is replaced with `[redacted]`.

## Known limits

- **Data lag:** Meta's insights can lag up to 48 hours. The weekly tool
  adds a note when its range ends within 2 days of today.
- **No zeros:** Meta leaves a metric out instead of returning 0. Totals
  for missing metrics are `null`, and the result lists them in
  `noDataFor` or a note.
- **Follows under 100 followers:** `follows_and_unfollows` is not returned
  for accounts with fewer than 100 followers; `follows` is then `null`.
  If that request fails outright, the weekly sums are still returned,
  `follows` is `null`, and a note carries Meta's error.
- **No weekly unique reach:** see "Why the weekly tool leaves out reach".
- **`impressions` is deprecated** and refused.
- **Media list:** at most the 10,000 most recent items; stories are only in
  `instagram_stories`, and only while live.
- **Rate limits** are not documented for this API. Meta's rate-limit error
  codes (4, 17, 32, 613) come back as readable messages.

### Not yet verified against the live API

These come from reading Meta's documentation, not from a live account, and
are kept easy to adjust:

- **Account insights, stories and metric names under Unified login.** The
  metric names are assumed to match the ones listed above; `/{ig-user-id}/stories`
  is unconfirmed. If Meta rejects a call, the tool returns Meta's message.
- **Day boundary timezone.** Weekly and date-only `since`/`until` values
  use UTC days: `since` is 00:00:00 UTC on the first day and `until` is
  23:59:59 UTC on the last. The timezone Meta uses for its daily buckets is
  not documented in what this was built from; compare a week against the
  Instagram app's insights and adjust `dayRangeToUnix()` in `src/dates.ts`
  if they disagree. The weekly result shows the exact `since`/`until` it
  sent.
- **`follow_type` values.** The weekly split reads `FOLLOWER` as follows
  and `NON_FOLLOWER` as unfollows; any other value is reported under
  `other` and not counted.
- **Media `owner`.** Meta documents `owner` as returned only in some
  cases; when it is missing, `instagram_media_insights` proceeds with a
  warning instead of refusing.
- **Response field names** for the account (`username`,
  `followers_count`, `media_count`) and media (`media_product_type`,
  `permalink`). Fields Meta does not return are left out rather than
  treated as errors.
- **Default STORY metric set** (`views, reach, replies, shares,
  total_interactions`).
- **Range length:** Meta may cap how long a `since`..`until` range can be
  for account insights. A longer `endDate` is passed through, and Meta's
  error is returned if it refuses.

## Development

```bash
npm run build && npm test
```

The tests use an injected fake `fetch` and synthetic responses: the exact
requests each tool builds, paging, weekly date validation, the follows
breakdown, error mapping, account resolution, the expiry checks, atomic 0600 writes, and
that the token never appears in any tool output, error or `save-token`
output. One test collects every request made by every tool in the suite
and checks each was a GET to `https://graph.facebook.com`.

## License

MIT
