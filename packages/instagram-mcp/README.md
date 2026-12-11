# @dranem05/instagram-mcp

MCP server for Instagram professional accounts (Business or Creator),
using the
[Instagram API with Unified Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started)
on `graph.facebook.com`: account stats, recent media, live stories,
media and account insights, weekly Monday-based totals, and publishing a
single feed image or image Story.

Every request goes to `https://graph.facebook.com`. The read tools only
send GET requests. The two publish tools are the only ones that send a
POST, and only to `/{ig-user-id}/media` and `/{ig-user-id}/media_publish`
(see [Publishing](#publishing)). The server has no tool that edits,
comments or deletes, so a published post cannot be removed through it.
Redirects are not followed, no request is retried, and a request with no
response after 30 seconds is aborted. Tool errors come back flagged
`isError`.

## Tools

| Tool | What it does |
|---|---|
| `instagram_account` | user_id, username, followers_count and media_count for the account the token reads, plus when the stored token expires (`null` when no expiry is known). Also the quickest "which account am I reading?" check. |
| `instagram_recent_media` | Recent posts and reels, newest first: id, permalink, timestamp, media_type, media_product_type and caption (truncated to 200 characters). Params: `since`, `until` (YYYY-MM-DD, ISO 8601 with a timezone, or unix seconds), `limit` (default 10, max 100), `include_caption` (default true). Follows the API's paging cursors. Stories are not in this list. |
| `instagram_stories` | Stories live right now (stories last 24 hours): id, permalink when present, timestamp, media_type. |
| `instagram_media_insights` | Insights for one post, reel or story. Params: `media_id`, `metrics` (optional). It first reads the media's `owner` and refuses media that belongs to a different account than the one this server reads (a token can read every account assigned to it); when Meta returns no owner, the result carries a warning that ownership could not be checked. With no metrics, it uses the media's `media_product_type` and requests a default set: `views, reach, likes, comments, shares, saved, total_interactions` for FEED and REELS (and when the type is unknown), `views, reach, replies, shares, total_interactions` for STORY. |
| `instagram_account_insights` | Thin passthrough to `/{ig-user-id}/insights`: `metrics` (array), `period` (default `day`), `metric_type` (`total_value` or `time_series`), `since`, `until`, `breakdown`, `timeframe`. Returns Meta's `data` plus a `totals` map, and a follows/unfollows split when you ask for `follows_and_unfollows` with `breakdown: "follow_type"`. |
| `instagram_weekly_metrics` | Totals for a Monday-based range: `views, total_interactions, likes, comments, shares, saves`, plus `follows`, `unfollows` and `net`. Params: `startMonday` (must be a Monday), `endDate` (optional, inclusive; defaults to that week's Sunday, or yesterday if the week is not over). |
| `instagram_publishing_limit` | Read-only. `quota_usage` (posts published in the current rolling 24 hours) and `config` (`quota_total`, `quota_duration` in seconds), from `/{ig-user-id}/content_publishing_limit`. |
| `instagram_publish_image` | **Posts publicly.** Publishes one JPEG to the feed. Params: `image_url`, `caption` (optional), `alt_text` (optional), `dry_run` (optional, default false). See [Publishing](#publishing). |
| `instagram_publish_story` | **Posts publicly.** Publishes one JPEG as a Story. Params: `image_url`, `dry_run` (optional, default false). No caption or alt text; passing either is refused. See [Publishing](#publishing). |

The first seven tools only read. The two publish tools post to the
account and cannot be undone through this server.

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
   `instagram_manage_insights`, and add `instagram_content_publish` only
   if you want the publish tools to work. Remove the other permissions.
   - `instagram_basic`: profile and media.
   - `instagram_manage_insights`: account and media insights.
   - `instagram_content_publish`: publishing feed images and Stories, and
     reading the publishing limit. Meta's permission table for publishing
     also lists `pages_read_engagement`. Without `instagram_content_publish`, the
     publish tools return a permission error naming it and the read tools
     are unaffected.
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
read tool's call on the recorded account id (including
`instagram_publishing_limit`) fails with Meta's code 100, the error adds
that the account may no longer be assigned to this token, with the
`save-token` command to pick an assigned one. The publish tools leave that
out: a code 100 there almost always means Meta rejected the image or a
parameter.

## Publishing

`instagram_publish_image` and `instagram_publish_story` **post publicly
to the account**. This server has no delete tool, so a post can only be
removed in the Instagram app. Try `dry_run: true` first: it checks the
inputs and the credentials file and returns the exact requests (paths and
params, never the token) that a real call would send, without sending
any.

A call follows Meta's container flow, once:

1. `POST /{ig-user-id}/media` with `image_url`, and `caption` and
   `alt_text` when given (a Story sends `media_type=STORIES` instead, with
   no caption or alt text). Meta returns a container id.
2. `GET /{container-id}?fields=status_code`, every 2 seconds, until the
   status is `FINISHED` (see [Time limit and canceling](#time-limit-and-canceling)
   for how long it waits).
3. `POST /{ig-user-id}/media_publish` with `creation_id=<container id>`.
   Meta returns the media id.
4. `GET /{media-id}?fields=id,permalink,media_type,timestamp`. The result
   carries `media_id`, `container_id` and those fields (a Story may have
   no permalink; missing fields are left out).

POST parameters and the token are sent form-encoded in the request body,
so a caption reaches Meta byte for byte, newlines, emoji, `&`, `=`, `#`
and `+` included.

### No retries, and why

A double post on a public account is the failure this design exists to
prevent, so:

- **One container and one publish request per call.** Nothing is
  retried: not the container, not `media_publish`.
- **Publishes only on `FINISHED`.** On `ERROR`, `EXPIRED`, an unrecognized
  status, a failed status check, or not yet `FINISHED` when the call's
  time for waiting runs out, nothing is published and the error names the
  container id and its last status. `PUBLISHED` on the container this call just created is reported,
  and nothing more is sent.
- **An unknown outcome is reported, not repeated.** If the publish request
  fails in any way (network error, timeout, an HTTP error, an unreadable
  body, or no media id), the error says the post may or may not have gone
  out, gives the container id, and says to check `instagram_recent_media`
  (or `instagram_stories`) before trying again.
- **Success after publish is final.** If reading the post's details fails
  after Meta accepted the publish, the call still succeeds with the media
  id and a note, so nothing invites a retry.
- **One publish at a time.** A second publish call while one is still
  running on the same server is refused before any request.
- **Unknown arguments are refused.** Each publish tool's input schema
  allows only the arguments it defines (`additionalProperties: false`),
  and the MCP SDK checks it before the tool runs, so a misspelled
  argument (`captions`, `alt`) or one the tool does not take (a `caption`
  for a Story) is an error naming it and the accepted ones, with nothing
  sent, in `dry_run` too.

### Time limit and canceling

MCP clients commonly give up on a request after 60 seconds (the MCP SDK's
default) and send a cancel. So a publish call finishes within about **45
seconds** of starting, whatever Meta does:

- The first 27 seconds are for looking up the account (only when the
  credentials file has no `user_id`), creating the container and
  checking its status. Each of those requests gets at most 5 seconds
  (10 for creating the container), cut to the time left in those 27
  seconds; a request is not started with under 2 seconds left.
- The last 18 seconds are kept for the publish request (15 seconds) and
  reading the published post (3 seconds). `media_publish` is sent only if
  the container is `FINISHED` and all 18 seconds are still left. If not,
  nothing is published, and the error names the container id and its
  last status. A new call creates a new container.

Canceling (or a client timeout, which sends a cancel) before
`media_publish` is sent stops the call: no further request is sent,
nothing is published, and the next publish call can run. A request
already in flight is left to finish, at most 10 seconds, before the
call stops. Once `media_publish` has been sent, a cancel changes nothing:
the request runs to its result. The post may then go out without that
result reaching the client (the SDK drops the reply to a canceled
request), so check `instagram_recent_media` (or `instagram_stories`)
before calling again.

### Limits checked before any request

A call that breaks one of these is refused with a clear error, and
nothing is sent:

- `image_url` must parse as an `https` URL, with no whitespace, control
  character or invisible format character anywhere in it (the URL parser
  would silently drop some of them, so Meta could fetch a different URL
  from the one checked) and no user name or password. The server never
  fetches the image itself.
- `caption`: at most 2,200 characters, 30 hashtags and 20 @-mentions.
- `alt_text`: at most 1,000 characters.

Characters are counted as UTF-16 code units, so an emoji counts as 2.
That is at least as strict as counting code points or grapheme clusters.
Hashtags and mentions are counted strictly too: the count includes at
least every ASCII and fullwidth `#` / `@` marker (`#`, `＃`, `@`, `＠`)
followed by a character other than whitespace or another marker, so
`C#1` and an email address count as well. Text with a broken (unpaired
surrogate) character is refused, since it cannot be sent unchanged.

### Limits Meta enforces that this server cannot check

The server never sees the file, so these are documented, not checked:

- **JPEG only.** Meta rejects PNG and other formats; the container ends
  in `ERROR`.
- **Publicly reachable URL.** Meta fetches the image from `image_url`.
- **Feed images:** aspect ratio 4:5 to 1.91:1, width 320 to 1440 px, at
  most 8 MB.
- **Stories:** 9:16 recommended. Link, poll and location stickers cannot
  be added to a Story through the API.
- **100 published posts per rolling 24 hours.** `instagram_publishing_limit`
  shows the current usage.
- **Permissions:** `instagram_content_publish` and `instagram_basic`
  (Meta's table also lists `pages_read_engagement`).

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
echo of it in an API response or error, as given or in the URL-encoded
and form-encoded forms a request carries it in, is replaced with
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

### Day boundaries

Meta's daily buckets are Pacific-time calendar days. In a `time_series`
response, each value's `end_time` is the **start** of its Pacific day
(`08:00:00+0000` in winter, `07:00:00+0000` in summer), not its end. A
range selects the whole days whose start falls between `since` and
`until`, so the UTC timestamps this server sends for `YYYY-MM-DD` inputs
(`since` at 00:00:00 UTC on the first day, `until` at 23:59:59 UTC on the
last) select exactly those calendar days. Querying a single day with UTC
or with Pacific bounds returns the same total.

### Checked against the live API

With a Unified login system user token on `v27.0`:
`me/assigned_instagram_accounts`, the account fields, the media list with
`since`/`until`/`limit` and paging, `/{ig-user-id}/stories` (an empty list
when nothing is live), media insights with the FEED and REELS default
sets, the media `owner` check, account insights with `total_value` and
`time_series`, the weekly sums, and the `follow_type` split (`FOLLOWER` is
follows, `NON_FOLLOWER` is unfollows).

### Not yet verified against the live API

- **Default STORY metric set** (`views, reach, replies, shares,
  total_interactions`): not yet run against a live story.
- **Media `owner`.** Meta documents `owner` as returned only in some
  cases; when it is missing, `instagram_media_insights` proceeds with a
  warning instead of refusing.
- **Range length:** Meta may cap how long a `since`..`until` range can be
  for account insights. A longer `endDate` is passed through, and Meta's
  error is returned if it refuses.
- **Publishing:** the container flow, `alt_text`, the `content_publishing_limit`
  response shape, and the form-encoded POST body follow Meta's
  documentation and are covered by tests with a fake `fetch`, but have
  not been run against the live API.

## Development

```bash
npm run build && npm test
```

The tests use an injected fake `fetch`, an instant fake sleep, and
synthetic responses: the exact requests each tool builds, paging, weekly
date validation, the follows breakdown, error mapping, account
resolution, the expiry checks, atomic 0600 writes, the publishing flow
(every container status, the time budget and per-request timeouts,
canceling before and after `media_publish`, failed and unreadable
publish responses, input limits and their boundaries, unknown arguments
through a real MCP client, caption encoding, dry runs), and that the token never appears in any tool output, error or
`save-token` output. One test collects every request made by every tool
in the suite and checks that each went to `https://graph.facebook.com`,
that the read tools sent only GETs, and that only the publish tools sent
POSTs, only to `/{id}/media` and `/{id}/media_publish`.

## License

MIT
