# @dranem05/instagram-mcp

Read-only MCP server for Instagram professional accounts (Business or
Creator), using the
[Instagram API with Instagram Login](https://developers.facebook.com/docs/instagram-platform/instagram-api-with-instagram-login)
on `graph.instagram.com`: account stats, recent media, live stories,
media and account insights, and weekly Monday-based totals.

Every request is a GET to `https://graph.instagram.com`. The server has no
tool that posts, edits, comments or deletes; the only call that is not a
data read is the token refresh, which is also a GET. Redirects are not
followed, and a request with no response after 30 seconds is aborted.
Tool errors come back flagged `isError`.

## Tools

| Tool | What it does |
|---|---|
| `instagram_account` | Username, user_id, followers_count and media_count for the authorized account, plus when the stored token expires. Also the quickest "which account am I authorized as?" check. |
| `instagram_recent_media` | Recent posts and reels, newest first: id, permalink, timestamp, media_type, media_product_type and caption (truncated to 200 characters). Params: `since`, `until` (YYYY-MM-DD, ISO 8601 with a timezone, or unix seconds), `limit` (default 10, max 100), `include_caption` (default true). Follows the API's paging cursors. Stories are not in this list. |
| `instagram_stories` | Stories live right now (stories last 24 hours): id, permalink when present, timestamp, media_type. |
| `instagram_media_insights` | Insights for one post, reel or story. Params: `media_id`, `metrics` (optional). With no metrics, it reads the media's `media_product_type` and requests a default set: `views, reach, likes, comments, shares, saved, total_interactions` for FEED and REELS (and when the type is unknown), `views, reach, replies, shares, total_interactions` for STORY. |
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

### 1. Meta app and token

You need an Instagram professional account (Business or Creator) and a
Meta developer account.

1. In the [Meta App Dashboard](https://developers.facebook.com/apps), create
   an app of type **Business**.
2. Add the **Instagram** product and choose **API setup with Instagram
   login**.
3. Under "Generate access tokens", add your Instagram professional account
   (you sign in to Instagram and accept the permissions). The account must
   be one you own and add to the app yourself; for that case no App Review
   is needed.
4. The permissions this server needs are `instagram_business_basic` and
   `instagram_business_manage_insights`.
5. Click **Generate token** next to the account and copy the token. It is a
   long-lived token, valid for 60 days.

### 2. Save the token

Build the package (below), then pipe the token in from the clipboard, so it
never appears in your shell history:

```bash
pbpaste | instagram-mcp save-token --slug mine
# or: pbpaste | node /path/to/instagram-mcp/dist/index.js save-token --slug mine
```

On Linux, use `xclip -o -selection clipboard` or `wl-paste` in place of
`pbpaste`. Running `save-token` with no pipe lets you paste the token and
press Ctrl-D.

`save-token` calls `/me` to check the token, then writes
`~/.config/instagram-mcp/instagram-<slug>-credentials.json` with mode 0600:

```json
{
  "access_token": "...",
  "obtained_at": "2026-01-05T12:00:00.000Z",
  "expires_at": "2026-03-06T12:00:00.000Z",
  "user_id": "17841400000000001",
  "username": "example_account"
}
```

It prints only the username and the expiry date. The slug is any name you
choose from letters, digits, `_` and `-`; it lets one machine hold tokens
for several accounts. Pass
`--token-dir <dir>` to use another directory.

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
token takes effect without a restart.

## Token refresh

Before an API call, the server checks the stored token:

- **At least 24 hours old and expiring within 45 days:** it calls
  `GET https://graph.instagram.com/refresh_access_token?grant_type=ig_refresh_token`
  and writes the new token atomically, with `obtained_at` set to now and
  `expires_at` to now plus the returned `expires_in` (60 days). Meta only
  refreshes a token that is at least 24 hours old and not yet expired.
- **Refresh fails:** the current token keeps being used, and the tool
  result carries a `warnings` entry saying so. The server waits an hour
  before trying to refresh again.
- **Refresh works but saving fails:** the refreshed token is used, the
  result warns that it could not be saved, and the save is retried on the
  next call.
- **A token is saved during a refresh:** if `save-token` replaced the file
  while a refresh was in flight, the file is kept and its token is used.
- **Expired:** an expired token cannot be refreshed. Tool calls return an
  error telling you to generate a new token in the App Dashboard and run
  `save-token` again.

So the token renews itself as long as some tool is called at least once
in the 45 days before it expires. The token is never written to a tool result, an error
or a log line; any echo of it in an API error message is replaced with
`[redacted]`.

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
- **Response field names** for `/me` (`user_id`, `followers_count`,
  `media_count`) and media (`media_product_type`, `permalink`). Fields
  Meta does not return are left out rather than treated as errors.
- **`/{ig-user-id}/stories`** with an Instagram Login token. If Meta
  rejects it, the tool returns Meta's error message.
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
breakdown, error mapping, the refresh decision, atomic 0600 writes, and
that the token never appears in any tool output, error or `save-token`
output. One test collects every request made by every tool in the suite
and checks each was a GET to `https://graph.instagram.com`.

## License

MIT
