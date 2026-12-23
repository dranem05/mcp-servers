# @dranem05/instagram-mcp

MCP server for Instagram professional accounts (Business or Creator),
using the
[Instagram API with Unified Login](https://developers.facebook.com/documentation/instagram-platform/instagram-api-with-unified-login/get-started)
on `graph.facebook.com`: account stats, recent media, live stories,
media and account insights, weekly Monday-based totals, publishing a
single feed image, image Story or Reel, reading the comments on the
account's own media, and posting a comment on it.

Every request goes to `https://graph.facebook.com`, except a Reel's video
bytes, which go to `https://rupload.facebook.com` (see [Reels](#reels)).
The read tools only send GET requests. Only the write tools send a POST:
to `/{ig-user-id}/media` and `/{ig-user-id}/media_publish` on the graph
host (see [Publishing](#publishing)), to `/{media-id}/comments` for a
comment, and to `/ig-api-upload/{version}/{container-id}` on the upload
host. The server has no tool that edits or deletes, so a published post or
comment cannot be removed through it. Redirects are not followed, no
request is retried, and a request with no response after 30 seconds is
aborted. Tool errors come back flagged `isError`.

## Tools

| Tool | What it does |
|---|---|
| `instagram_account` | user_id, username, followers_count and media_count for the account the token reads, plus when the stored token expires (`null` when no expiry is known). Also the quickest "which account am I reading?" check. |
| `instagram_recent_media` | Recent posts and reels, newest first: id, permalink, timestamp, media_type, media_product_type and caption (truncated to 200 characters). Params: `since`, `until` (YYYY-MM-DD, ISO 8601 with a timezone, or unix seconds), `limit` (default 10, max 100), `include_caption` (default true). Follows the API's paging cursors. Stories are not in this list. |
| `instagram_stories` | Stories live right now (stories last 24 hours): id, permalink when present, timestamp, media_type. |
| `instagram_media_insights` | Insights for one post, reel or story. Params: `media_id`, `metrics` (optional). It first reads the media's `owner` and refuses media that belongs to a different account than the one this server reads (a token can read every account assigned to it); when Meta returns no owner, the result carries a warning that ownership could not be checked. With no metrics, it uses the media's `media_product_type` and requests a default set: `views, reach, likes, comments, shares, saved, total_interactions` for FEED and REELS (and when the type is unknown), `views, reach, replies, shares, total_interactions` for STORY. |
| `instagram_account_insights` | Thin passthrough to `/{ig-user-id}/insights`: `metrics` (array), `period` (default `day`), `metric_type` (`total_value` or `time_series`), `since`, `until`, `breakdown`, `timeframe`. Returns Meta's `data` plus a `totals` map, and a follows/unfollows split when you ask for `follows_and_unfollows` with `breakdown: "follow_type"`. |
| `instagram_weekly_metrics` | Totals for a Monday-based range: `views, total_interactions, likes, comments, shares, saves`, plus `follows`, `unfollows` and `net`. Params: `startMonday` (must be a Monday), `endDate` (optional, inclusive; defaults to that week's Sunday, or yesterday if the week is not over). |
| `instagram_media_comments` | Comments on one of the account's posts or Reels, newest first: id, text (whole), timestamp, username, from_id, like_count, hidden, and each comment's replies. Params: `media_id`, `limit` (default 50, max 500), `include_replies` (default true). Reads the media's `owner` first and refuses another account's media; when Meta returns no owner, the result carries a warning. Follows the API's paging cursors (50 per page); `moreRepliesAvailable` marks a comment with more replies than Meta returned inline. Needs `instagram_manage_comments`. |
| `instagram_publishing_limit` | Read-only. `quota_usage` (posts published in the current rolling 24 hours) and `config` (`quota_total`, `quota_duration` in seconds), from `/{ig-user-id}/content_publishing_limit`. |
| `instagram_publish_image` | **Posts publicly.** Publishes one JPEG to the feed. Params: `image_url`, `caption` (optional), `alt_text` (optional), `dry_run` (optional, default false). See [Publishing](#publishing). |
| `instagram_publish_story` | **Posts publicly.** Publishes one JPEG as a Story. Params: `image_url`, `dry_run` (optional, default false). No caption or alt text; passing either is refused. See [Publishing](#publishing). |
| `instagram_reel_create` | Starts a Reel; does not publish. Creates a Reel container from a local file (`video_path`, uploaded by this server) or a public `video_url`. Params: one of `video_path` / `video_url`, `caption`, `cover_url`, `thumb_offset` (ms), `share_to_feed`, `dry_run`. Returns the container id, whether the upload finished, and its status. See [Reels](#reels). |
| `instagram_reel_upload` | Continues a local-file upload that did not finish. Params: `container_id`, `video_path` (the same, unchanged file), `offset` (optional, default 0), `dry_run`. |
| `instagram_reel_status` | Reads a Reel container's `status_code` and says what to do next, plus this server's record of it; for a container with a caption, also lists every live Reel with that caption from recent media, and says not to post it again when one is (see [Reels](#reels)). Reads only: changes nothing at Meta or in this server's records. Params: `container_id`; omit it to list the containers this server created for the account in the last 7 days. |
| `instagram_publish_reel` | **Posts publicly.** Publishes a Reel container that Meta reports `FINISHED`, once. Params: `container_id`, `dry_run`. |
| `instagram_post_comment` | **Posts publicly.** One comment on the account's own post or Reel (for example a first comment). Params: `media_id`, `message`, `dry_run`. |

The first eight tools and `instagram_reel_status` only read from Meta. The publish
and comment tools post to the account and cannot be undone through this
server.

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
   - `instagram_content_publish`: publishing feed images, Stories and
     Reels, and reading the publishing limit. Meta's permission table for publishing
     also lists `pages_read_engagement`. Without `instagram_content_publish`, the
     publish tools return a permission error naming it and the read tools
     are unaffected.
   - `instagram_manage_comments`: only for `instagram_media_comments` and `instagram_post_comment`.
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

## Reels

A Reel takes several calls, because Meta processes the video for up to
several minutes (it suggests checking about once a minute, for up to 5
minutes) and every call here ends within about 45 seconds:

1. `instagram_reel_create` sends `POST /{ig-user-id}/media` with
   `media_type=REELS` and either `video_url` or `upload_type=resumable`,
   plus `caption`, `cover_url`, `thumb_offset` and `share_to_feed` when
   given. With `video_path` it then sends the file in one request (below).
   It reads the container's status once if time allows.
2. `instagram_reel_status` with the container id, until it is `FINISHED`.
3. `instagram_publish_reel` reads the status once, and only on `FINISHED`
   sends one `media_publish` request, then reads the published Reel.

Try `dry_run: true` on any of them first: it runs every input check and
the record checks, and returns the requests that would be sent, without
sending any (no account lookup either; a missing `user_id` is noted). For
a local file it also states the upload limit below for that file's size.

### Scheduling

Meta's content-publishing API has no scheduled publish: no
`scheduled_publish_time` or unpublished state for Instagram media. A post
goes out when `media_publish` is sent, and an unpublished container
expires 24 hours after it was created. So this server does not offer
scheduling. The nearest equivalent is to split the work in time: create
the container and wait for `FINISHED` up to 24 hours ahead, then have a
scheduler (cron, a scheduled agent task) call `instagram_publish_reel`
with the container id at the chosen time. Publishing then takes one
call, and its refusals (expired, not `FINISHED`, already published) are
the same as for any other publish.

### Sending a local file

The bytes go to
`https://rupload.facebook.com/ig-api-upload/{version}/{container-id}`, a
URL this server builds from the API version and the numeric container id.
The `uri` in Meta's create reply is never used as a target. The request
carries the token in an `Authorization: OAuth` header (rupload's
documented form), `offset`, `file_size`, and the file's bytes from
`offset` to the end. Like every request it refuses redirects, any other
host, port, path or query, and is redacted in errors.

`video_path` must be an absolute path to a non-empty `.mp4` or `.mov`
file of at most 300 MB.

**Limit: a local file must be sent within one call, at most about 42
seconds** (the call's 45 seconds less 3 kept for the result), less the
time already spent in that call. A file the link cannot send in that time
cannot be uploaded from a local path, however often it is tried: host it
and pass `video_url` instead. A 25 MB file needs about 5 Mbit/s of upload.

If the upload does not finish (a network error, a cancel, a timeout, or
Meta not confirming it), the result is an error that names the container
and says `upload: incomplete`; nothing is public. After a timeout it gives
the file size and the time the upload had, and says a repeat helps only on
a link fast enough for the file; after a second timeout for the same
container it says the file cannot be uploaded from a local path on this
link. Otherwise continue with `instagram_reel_upload` (same `container_id`
and `video_path`). It first reads the container's status: `FINISHED`
means the video arrived, and `PUBLISHED`, `ERROR` and `EXPIRED` are
reported; otherwise it sends the file again. Meta documents `offset` as
the first byte being sent, but not, for Instagram containers, how to read
how much of an interrupted upload it kept, so the default (0) resends the
whole file.

The file is read without blocking the server, within the time the
upload would have: a read that takes longer (for example a file a cloud
drive must download first) ends the call with `upload: not started` on
time, and a cancel ends the read at once. One Reel upload runs at a time per server, since an upload holds the
whole file in memory; a second is refused until the first ends.

### Records, and what a retry can do

Every container is recorded in the directory
`~/.config/instagram-mcp/instagram-<slug>-reels/` (mode 0700) before
anything more is sent for it, one set of files per container, each mode
0600:

| File | Meaning |
|---|---|
| `<id>.json` | Account id, when, from a file or URL, the file's size and modification time, upload progress. Created exclusively; changed only by writing a temp file and renaming it over this one. |
| `<id>.uploaded` | Meta confirmed the whole upload. |
| `<id>.publish-<n>` | Publish attempt `n` was sent (`n` counts from 1). |
| `<id>.publish-<n>.closed` | Attempt `n` is known to have published nothing, and why. |
| `<id>.published` | The container was published (with the media id when known). |

Every marker is created exclusively and never changed. A new record or
marker is written whole to a temp file and then hard-linked into place, so
it never exists with partial or empty contents; a temp file left by a
crash is removed with its container's files. The container id
must be a plain number, so it cannot name a file outside the directory.
There is no shared file and no lock: server processes (one per session)
working on different containers never touch the same file. A container's
files are removed 7 days after it was created, or, when its record file
cannot be read, 7 days after that file was last written. A publish marker
whose time cannot be read is shown as sent when its file was last
written. Only a `.closed` marker that records Meta's refusal closes an
attempt; a damaged one leaves it open.

- **After a timeout or cancel** the client may never see a result.
  `instagram_reel_status` with no `container_id` lists the recorded
  containers (and names any record file it cannot read), so a created
  container can always be found. A create that fails without a reply from
  Meta may have made a container whose id is unknown; it is never
  published by this server and Meta expires it after 24 hours.
- **Publishing refuses**, saying which: a container with no record here,
  one created on another account, one already published, one with a
  publish attempt whose outcome is unknown, one whose upload is still
  running on this server, and one whose status is not `FINISHED`.
  Before `media_publish` is sent, the next attempt's marker is created
  exclusively; whichever call or process creates it is the only one that
  sends, and no later attempt is made until that one is closed. So across
  any number of processes, `media_publish` is sent at most once per
  container unless Meta definitely refused the earlier request.
- **Definitely refused** means Meta's reply matches one of these, which
  its [content-publishing error
  codes](https://developers.facebook.com/docs/instagram-platform/instagram-graph-api/reference/error-codes)
  describe as publishing nothing:

  | HTTP | Code | Subcode | Meaning |
  |---|---|---|---|
  | 400 | 9007 | 2207027 | The media is not ready to be published. |
  | 400 | 9 | 2207042 | The account reached its daily publishing limit. |

  That closes the attempt, and the container can be published again.
  Nothing else closes an attempt. Anything else (another code or subcode, including transient ones such
  as 1, 2 or -1, a 5xx, a reply without Meta's error object, a timeout or
  a network error) leaves the outcome unknown and the container blocked.
- **An unknown outcome is never reopened.** No status read settles it,
  however long after the request: not `FINISHED`, and not `PUBLISHED`
  either, which is reported on each call (Meta's status is read every
  time) but never written to the record. The container stays blocked for
  good. This server never republishes it.
- **`instagram_reel_status` reads only.** It writes none of this server's
  records (a container's files are only removed once they expire), so
  calling it again never changes what it can say.
- **Reels with the caption.** For a container created with a caption,
  every `instagram_reel_status` call also sends one `GET /{ig-user-id}/media`
  with `limit=50` and `since` set 5 minutes before the earliest container
  this server recorded on the account with the same caption, so a retry
  container shows the first container's Reel. It lists, in `live_check`,
  every `REELS` item whose caption equals that caption (line endings
  unified and outer whitespace dropped), published no earlier than 5
  minutes before that container was created (for clock differences);
  those published after it come first, oldest first. The status read and
  the media read run independently, so one failing does not hide the
  other; a call that could read neither is an error.
- **One set of words for the same facts.** `meaning` comes only from
  what the call read (Meta's status and the media list), the container's
  publish state and this server's other records on the account with the
  same caption. When anything suggests a Reel with this caption may
  already be out, it is one verdict about the caption, and the status's
  own advice (such as "create a new Reel") is left out. In order:
  1. A Reel with the caption is live in recent media: `A Reel with this
     caption is live: <permalink>. Do not post it again.`, whatever the
     container's status and whichever container posted it.
  2. This container was published, from its own publish reply.
  3. This container's publish outcome is unknown and Meta reports it
     `PUBLISHED`: live, do not post it again.
  4. Another container with the caption was published, from its own
     publish reply: already published, even if recent media does not show
     it yet; do not create a new Reel with this caption.
  5. A Reel with the caption may be out: this container's or another
     container's publish outcome is unknown, or a record cannot be read
     (and so could be one). It says what was and was not seen, and not to
     post it yet: if Meta's status is not `PUBLISHED` and no Reel with this
     caption shows after about 10 minutes, check the account in the
     Instagram app before posting it. Meta's listing can lag, so "not seen
     yet" is never advice to post again.
  6. Otherwise, what the status means (processing, ready, failed,
     expired).

  "Publish this container" is named only when Meta reports it `FINISHED`
  and no publish request was sent for it. These are reports only: the
  status tool does not stop a publish.

  The caption (empty when none) is stored in each container's record. A
  record without one, or with an empty caption, is not searched.
- **One upload, one publish and one comment at a time** per server.

### Comments

`instagram_post_comment` reads the media's `owner` and refuses media that
is not this account's, or whose owner Meta does not return. It sends one
`POST /{media-id}/comments` with the `message` form-encoded (at most 2,200
characters), never retried; an unknown outcome says to check the post's
comments before trying again.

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
- **Reels and posting a comment:** not yet run against the live API. In
  particular: that rupload accepts the token in the `Authorization`
  header for a Unified login token; whether a resend from offset 0 after
  an interrupted upload is accepted; Meta's reply shapes for the upload
  and for an upload error; the `status` field's text; that comment
  `owner` is returned; the comment length limit; that the two allowlisted
  refusals arrive with those codes and subcodes; and that a published
  container reports `PUBLISHED`. Caption matching for a lost publish
  result was checked against the live media list of real Reels.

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
through a real MCP client, caption encoding, dry runs), Reels (upload in
one call, timeouts cut to the call's time including the file read, a
cancel during the read or the upload, timeout messages, one upload at a
time, a network error mid-upload and continuing, every container status,
refusing unfinished, foreign and already-published containers, a refused
publish that may be retried only after an allowlisted refusal, a file read
that stalls or is canceled, container ids that try to leave the record
directory, and real concurrent server processes publishing the same
containers and recording different ones, host pinning), comments, and
that the token never appears in any tool output, error or
`save-token` output. One test collects every request made by every tool
in the suite and checks that each went to `https://graph.facebook.com`,
that the read tools sent only GETs, and that only the publish tools sent
POSTs, only to `/{id}/media` and `/{id}/media_publish`; a second does the
same for the Reel and comment tools, with `rupload.facebook.com` as the
only other host.

## License

MIT
