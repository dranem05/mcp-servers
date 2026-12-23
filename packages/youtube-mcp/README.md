# @dranem05/youtube-mcp

MCP server for YouTube channels: analytics (channel stats, raw
[YouTube Analytics API](https://developers.google.com/youtube/analytics)
queries, weekly Mon–Sun rollups) plus a small set of write tools for
comments, video uploads, captions, playlists, video metadata, thumbnails,
and live broadcasts.

## Tools

| Tool | What it does |
|---|---|
| `youtube_channel_stats` | Lifetime snapshot for the authorized channel: subscribers, total views, video count. Also the quickest "which channel am I authorized as?" check. |
| `youtube_analytics_query` | Raw Analytics API passthrough — any metrics/dimensions/filters/sort over a date range (e.g. `views,estimatedMinutesWatched,subscribersGained` by `day` or `video`). |
| `youtube_weekly_metrics` | Monday-to-Sunday weekly buckets of views, watch minutes, and subscribers gained/lost/net. Emits every week in range (zero weeks included); incomplete trailing weeks are flagged `partial`. |
| `youtube_comment_post` | Post a new top-level comment on a video, as the authorized channel. Write tool — see "Write tools" below. |
| `youtube_comment_reply` | Reply to an existing top-level comment. Write tool. |
| `youtube_comment_update` | Edit a comment the authorized channel authored. Write tool. |
| `youtube_video_update_description` | Replace a video's description without disturbing its other metadata. Write tool. |
| `youtube_video_get` | Read a video's current metadata (title, full description text and its length, categoryId, tags, privacyStatus, publishAt, made-for-kids flags, recordingDate, live-stream times and active chat ID). Works for private and scheduled videos. Read-only; use it to verify any write. |
| `youtube_channel_uploads` | List the authorized channel's uploads, newest first, including private, unlisted and scheduled videos, with privacy, `publishAt`, upload status and duration; paged with `pageToken`. Read-only; the way to find a video's ID without a link. |
| `youtube_comments_list` | List a video's top-level comments with all their replies: author, author channel ID, plain text, times, likes, and whether the video's own channel wrote it. Can list comments held for review. Stops after about 40 s or on cancel and returns what it has, marking threads whose replies were not all fetched. Read-only; use it to read back a posted comment or reply. Cannot show pins (see below). |
| `youtube_video_update_metadata` | Change any of title, privacyStatus, categoryId, selfDeclaredMadeForKids, recordingDate without disturbing anything else. Write tool. |
| `youtube_video_set_publish_time` | Set, change or clear (`null`) a private video's scheduled publish time, leaving every other status field as it is; reports the publish time YouTube's answer shows. Write tool. |
| `youtube_video_set_thumbnail` | Upload a local JPEG or PNG (up to 2 MiB) as a video's custom thumbnail. Write tool. |
| `youtube_video_upload` | Upload a local video file (resumable, in chunks), with title, description, tags, category, privacy, scheduled `publishAt`, made-for-kids and subscriber notification. Reports what YouTube stored. Write tool. |
| `youtube_video_upload_continue` | Carry on, or learn the outcome of, an upload a previous call started for the same file. Write tool. |
| `youtube_video_upload_abandon` | Drop an unfinished upload so the file can be started fresh. Write tool. |
| `youtube_captions_upload` | Upload a local SubRip (.srt) or WebVTT caption file as a track on a video. Write tool. |
| `youtube_playlist_add` | Add a video to a playlist, at an optional position. Write tool. |
| `youtube_broadcast_update` | Set a live broadcast's latency preference (normal, low, ultraLow) before it starts. Write tool. |
| `youtube_chat_moderator_add` | Make a channel a live-chat moderator via a broadcast's chat. Write tool. |
| `youtube_chat_moderator_remove` | Remove a live-chat moderator by the moderator ID that `youtube_chat_moderator_add` returned. Write tool. |

### Write tools

These call the Data API's write endpoints and need the additional OAuth
scope described under "Authentication" below. Malformed input and a
credential without a write scope are refused before the API is called,
with a specific message. Video and broadcast writes also read the
resource first and refuse one whose channel differs from the authorized
channel. That ownership pre-check is best-effort: it is skipped when
either channel ID is unavailable, and the API still enforces ownership
itself, rejecting a write to a resource the channel does not own.

| Tool | Endpoint | Parts sent | Accepted scopes |
|---|---|---|---|
| `youtube_comment_post` | `commentThreads.insert` | `snippet` | `youtube.force-ssl` |
| `youtube_comment_reply` | `comments.insert` | `snippet` | `youtube.force-ssl` |
| `youtube_comment_update` | `comments.update` | `snippet` | `youtube.force-ssl` |
| `youtube_video_update_description` | `videos.update` | `snippet` | `youtube`, `youtube.force-ssl`, `youtubepartner` |
| `youtube_video_update_metadata` | `videos.update` | only the parts holding a passed field: `snippet`, `status`, `recordingDetails` | `youtube`, `youtube.force-ssl`, `youtubepartner` |
| `youtube_video_set_publish_time` | `videos.update` | `status` | `youtube`, `youtube.force-ssl`, `youtubepartner` |
| `youtube_video_set_thumbnail` | `thumbnails.set` (media upload) | n/a | `youtube`, `youtube.force-ssl`, `youtubepartner`, `youtube.upload` |
| `youtube_video_upload` | `videos.insert` (resumable upload) | `snippet`, `status` | `youtube`, `youtube.force-ssl`, `youtubepartner`, `youtube.upload` |
| `youtube_video_upload_continue` | the same upload session (status query, then chunks) | n/a | `youtube`, `youtube.force-ssl`, `youtubepartner`, `youtube.upload` |
| `youtube_video_upload_abandon` | the same upload session (status query only, and only if the last bytes were ever sent) | n/a | `youtube`, `youtube.force-ssl`, `youtubepartner`, `youtube.upload` |
| `youtube_captions_upload` | `captions.list`, then `captions.insert` (multipart upload) | `snippet` | `youtube.force-ssl`, `youtubepartner` |
| `youtube_playlist_add` | `playlistItems.list`, then `playlistItems.insert` | `snippet` | `youtube`, `youtube.force-ssl`, `youtubepartner` |
| `youtube_broadcast_update` | `liveBroadcasts.update` | `contentDetails` | `youtube`, `youtube.force-ssl` |
| `youtube_chat_moderator_add` | `liveChatModerators.insert` | `snippet` | `youtube`, `youtube.force-ssl` |
| `youtube_chat_moderator_remove` | `liveChatModerators.delete` | n/a (delete takes a moderator ID) | `youtube`, `youtube.force-ssl` |

- **No pin tool, on purpose.** The Data API has no endpoint to pin a
  comment (`comments.setModerationStatus` is comment moderation, a
  different thing — it does not pin). Pinning is a YouTube Studio-only
  action; if you need a comment pinned, post it with `youtube_comment_post`
  and pin it by hand afterward. Reading does not help either: no comment
  resource field says whether it is pinned, so `youtube_comments_list` can
  confirm a comment's text and author but not its pin; check the watch page.
- **`youtube_video_update_description` is a strict read-modify-write.**
  `videos.update` replaces the *entire* `snippet` part of a video resource,
  not just the fields you send — sending only a description would silently
  wipe the title, categoryId, tags, and defaultLanguage off a live video.
  This tool fetches the current snippet first, changes only the
  description, and sends the whole thing back. It also rejects videos the
  authorized channel doesn't own and descriptions over 5000 characters
  before calling the API, rather than surfacing an opaque 403 or a
  server-side truncation.
- **Localized descriptions are a separate, unaffected thing.** A video's
  `localizations` (per-language title/description overrides) is a sibling
  field of `snippet`, not nested inside it — an update scoped to
  `part=snippet` cannot touch it either way. `youtube_video_update_description`
  reports which language codes have localized overrides in its response, so
  you notice if one is now stale relative to the description you just
  changed, but it does not update them; do that with a separate
  `videos.update` call using `part=localizations` if needed.
- **`youtube_video_update_metadata` is the same read-modify-write, across
  parts.** `videos.update` replaces every part it is sent: omitted fields
  are cleared (description, tags) or reset to defaults (`embeddable` and
  `publicStatsViewable` to false, `license` to `youtube`,
  `defaultAudioLanguage` to `en-US`). The tool reads the video, copies each
  part a passed field lives in exactly as returned, changes only that
  field, and sends only those parts. Output-only `status` fields
  (`uploadStatus`, `madeForKids`, and the failure/rejection reasons) are
  left out of the request. It refuses, before calling the API, a title over
  100 characters or containing `<` or `>`, a privacyStatus other than
  public/unlisted/private, a non-numeric categoryId, a malformed
  recordingDate, and moving a video with a scheduled `publishAt` to public
  or unlisted (that would silently cancel the schedule; clear it first with
  `youtube_video_set_publish_time`).
- **`youtube_video_set_publish_time` sets or clears a schedule.** It reads
  the video's status, re-sends every writable status field unchanged with
  the new `publishAt`, and reports the publish time before and the one
  in the update's response. YouTube's reads and answers can lag a write to
  the same video made a few seconds earlier (seen live: back-to-back writes
  read and answered with the previous state, though every write landed),
  so leave about 15 s between writes to one video and re-check with
  `youtube_video_get` when the result says it differs. Clearing sends `publishAt: null` explicitly: the
  API keeps an existing schedule when the field is merely left out. Only a
  private video can carry a schedule, so a public or unlisted video is
  refused, as is a time less than 2 minutes ahead (a passed time would
  publish the video at once).
  recordingDate takes a date (`2026-01-31`) or an ISO 8601 date-time with a
  timezone. YouTube stores the date only, and the date is taken as written:
  the time and offset are ignored, so `2026-01-31T21:00:00-05:00` stores
  2026-01-31, not the UTC date. Any update that
  sends `recordingDetails` also clears the deprecated recordingDetails
  location fields.
- **Reset-on-omit warnings.** If the read lacked a field that
  `videos.update` resets when omitted (`snippet.defaultAudioLanguage` to
  `en-US`; `status.embeddable` and `status.publicStatsViewable` to false;
  `status.license` to `youtube`) in a part being sent, the update still goes
  ahead, and the result of `youtube_video_update_metadata` or
  `youtube_video_update_description` carries a `warnings` array naming each
  field and the value YouTube will set.
- **`youtube_video_set_thumbnail` checks the file locally first.** The path
  must be absolute, and the file must exist, be a JPEG or PNG by its signature bytes (not its extension),
  and be at most 2 MiB. The API accepts larger files for most videos, but
  only 2 MiB for videos in the Movies category, and YouTube's thumbnail
  guidance is "under 2 MB", so 2 MiB is the limit that works everywhere.
  The file is read once, and those checked bytes are what gets uploaded.
  The channel must be allowed to use custom thumbnails; otherwise the API
  returns 403.
- **Uploads are spread over as many calls as they need.** MCP clients
  commonly give up on a request after 60 s, and a video often takes longer
  than that to send, so each upload call works within a 45 s budget and
  honors cancel. `youtube_video_upload` starts a resumable session and sends
  the file in chunks (4 MiB by default; `chunkSizeMiB` 1-64 for a slow or
  fast link) while the budget lasts. If the file is not all sent, the
  result says `state: "in_progress"` with the bytes Google has confirmed,
  and `youtube_video_upload_continue` with the same `filePath` carries on
  from the byte Google last confirmed. When the answer to the last request
  was not read (a chunk cut off by a timeout, a dropped connection or a
  cancel), it first asks Google how many bytes it holds, so the upload is
  resumed from the right byte. Up to 3 consecutive failures (no response, or
  HTTP 500/502/503/504) are retried within a call from Google's reported
  position; after that the call stops and the next one resumes. A chunk
  still in flight when the call's time runs out is aborted. Whether Google
  keeps the part of an aborted chunk it had already received is not
  verified: if it does not, a chunk that never finishes within one call is
  re-sent by every call and the upload makes no progress. On a slow link,
  pass a smaller `chunkSizeMiB` so that each chunk finishes well within a
  call.
- **Every upload result says whether a video exists.** `videoCreated` is
  `true`, `false`, or `"unknown"`. It is `"unknown"` only when a request
  carrying the file's last byte went out and its answer was not read (a
  timeout, a cancel, the client giving up); `youtube_video_upload_continue`
  then asks Google, which answers a finished upload with the created video,
  and reports it without sending anything again. The record is kept on disk,
  so this works even if the call's result never reached the client or the
  server restarted. If the session has expired by then (Google answers
  404), the result stays `"unknown"`, and you should check the channel's
  uploads. If Google confirms the upload (HTTP 200/201) but its answer
  cannot be read or has no video id, the result is
  `state: "completed_id_unknown"`, `videoCreated: true`, with an `error`
  saying so: the session is kept, and `youtube_video_upload_continue` asks
  Google for the video again and reports its id; if the session has
  expired by then, the id can no longer be read that way, and you should
  find the video among the channel's uploads (`youtube_channel_uploads`).
  Such an upload counts as uploaded and is never retried by itself; while
  its id can still be read, a new upload of the content is refused even
  with `upload_again: true`, so run `youtube_video_upload_continue` first.
  Once the session has expired, `upload_again: true` creates another copy.
- **No silent second upload; uploads are identified by content.** A file's
  content fingerprint is its size plus a SHA-256 of its first and last MiB.
  Uploads are recorded and found by that fingerprint only; the path is
  shown in messages but never used to find an upload. `youtube_video_upload`
  refuses content that has an upload in progress (continue or abandon it),
  and content already uploaded unless `upload_again: true`, wherever the
  file now is and whatever it is called; new content at a path used before
  uploads normally. `youtube_video_upload_continue` and
  `youtube_video_upload_abandon` fingerprint the file now at `filePath` and
  act on the upload of that content, so a moved file is found, but a file
  that is gone, or whose first or last MiB changed, is not: they return an
  error rather than guess. Continue also refuses a file whose modification
  time changed since the upload began, unless its last bytes were already
  sent (then it only asks Google for the outcome). Within a call, the
  file at the path is checked again after each chunk is read; if it is a
  different file (another inode, even with the same size and modification
  time) or its size or modification time changed, that chunk and the rest
  are not sent. A file rewritten in place that keeps its size and
  modification time is not detected. Fingerprinting reads the file
  asynchronously within the call's 45 s budget and stops on cancel.
- **One record file per upload, no shared state file and no lock.**
  Records live in `<token-dir>/youtube-<slug>-uploads/`, one JSON file per
  upload named `<size>-<sha256>.<n>.json` from the fingerprint. A record is
  created exclusively (written in full, then hard-linked into place, which
  fails if the name exists), so when several server processes (one per
  client session) start the same content at once, exactly one starts an
  upload and the others are refused. Only the process that owns a record
  rewrites it, by writing a temporary file and renaming it over the
  record, so processes uploading different content never touch each
  other's files. A record names its owner (pid, a random per-process id,
  and the process start time as `ps -o lstart=` reports it). Another
  process that is still running is refused when it tries to continue or
  abandon that upload; once the owner has exited (its pid is free, or
  held by a process with a different start time), the next caller takes
  the upload over, again by an exclusive create. When the owner's start
  time cannot be compared (a record without one, or `ps` gave no answer
  within 2 s) and its pid is in use, the upload stays refused, and the
  refusal names the record file to remove by hand if the owner is known
  to have exited. When content is uploaded again
  (after a failed or abandoned upload, or with `upload_again`), the new
  upload gets the next number `n`; earlier records stay, including those
  of earlier videos. Records of uploads that ended without a video
  (failed, abandoned, or expired before the last bytes were sent) are
  removed 30 days after their last change, in the background when an
  upload starts; records of a video that exists or may exist, and records
  in progress, are never removed, since they are what refuses a second
  upload of the same content. Every read and write of records, and the
  readability check on the video file, is waited for
  only as long as the call's 45 s budget allows, so a record directory on
  storage that stops answering ends the call with a message rather than
  stalling the server. A write the call stopped waiting for still
  completes, and this process applies its later writes after it.
- **The upload session address is a secret, kept on disk only.** Anyone
  holding a resumable session's address can write to that upload, so it is
  never returned in a result or error; results and errors also have the
  access token, any bearer credential and any `upload_id` value redacted.
  It is stored only in the upload's record file (mode 0600, in a directory
  of mode 0700) beside the credentials file, whose refresh token already
  grants more than the session address does, and is deleted from the
  record once the upload completes, fails, expires or is abandoned. A
  record that cannot be parsed is left untouched, and uploads of its
  content are refused until it is dealt with; other content is unaffected.
- **The result reports what YouTube stored, not what was asked.** On
  completion it returns `videoId`, `privacyStatus`, `uploadStatus` and
  `publishAt` from Google's response, and, when the stored privacy or
  publish time differs from the request (for example uploads from an API
  project that has not passed YouTube's API audit can be locked to private),
  a `storedDiffersFromRequested` list saying so.
- **`youtube_video_upload` checks before sending.** The path must be
  absolute; the file must exist, be a readable regular file, non-empty and
  at most 256 GiB. Title 1-100 characters, description up to 5000, neither
  with `<` or `>`; tags up to 500 characters as YouTube counts them
  (separators count, a tag with a space counts 2 more), no commas in a tag;
  numeric `categoryId`. `privacyStatus` and `selfDeclaredMadeForKids` are
  required, since YouTube would otherwise default a new upload to public.
  `publishAt` must be an ISO 8601 date-time with a timezone, at least 10
  minutes ahead, with `privacyStatus: "private"`; it is sent in UTC. No
  chunk is sent that could still be in flight at the requested `publishAt`,
  since an upload finishing after it publishes the video at once: the check
  uses the wall clock and the chunk's timeout (cut to what is left of the
  call's budget, which counts every moment since the call began, including
  fingerprinting and reading the chunk), and runs immediately before each
  chunk is sent. The video's
  content type comes from its extension (`application/octet-stream` when
  unknown). Uploads count against YouTube's separate upload quota (100 a
  day by default).
- **`youtube_video_upload_abandon` never discards a video that exists.**
  If no request carrying the last byte was ever sent, the upload cannot
  have completed and is dropped without a request. Otherwise it asks Google
  first, and if the upload completed it reports the video instead. The
  session itself is left to expire at Google.
- **`youtube_captions_upload` and `youtube_playlist_add` check for an
  existing entry first.** The caption tool lists the video's tracks
  (50 quota units) and reports an existing non-automatic track with the
  same language and name instead of inserting (400 units); the playlist
  tool lists the playlist for the video (1 unit) and reports the existing
  item instead of inserting (50 units). YouTube's playlist listing can take
  a few seconds to show a new item, so the playlist tool also remembers the
  items this server process added in the last 10 minutes and reports one of
  those as already there. An add whose answer was lost is held for 2
  minutes: a retry in that time inserts nothing and says the item may
  already be there; after it, the listing alone decides. So when an insert's answer is lost,
  calling again is safe; when Google accepted an insert but its response
  body could not be read, the result says so. Caption files must be SubRip or WebVTT with timed
  cues (the API no longer syncs untimed transcripts), valid UTF-8 and at
  most 20 MiB, detected by content; the track name is at most 150 bytes of
  UTF-8. A playlist `position` applies only to manually sorted playlists;
  the result says when the stored position differs.
- **`dry_run: true`** on `youtube_video_upload`, `youtube_captions_upload`
  and `youtube_playlist_add` runs every check the real call runs (file,
  lengths, publish time, scopes, the upload record) and returns the
  requests that would be sent, without sending any or fetching a token.
  On `youtube_video_upload_continue` it runs the same checks (file
  changed, `publishAt`, another live process owning the upload) and reports
  the recorded state and what the real call would do, including when it
  would only ask Google for the upload's status.
- **Unknown arguments are refused.** The upload, caption and playlist tools
  refuse any argument they do not define, so a misspelled one is never
  dropped while the write goes ahead.
- **`youtube_broadcast_update` re-sends the rest of `contentDetails`.** The
  update requires the monitor-stream settings on every call and turns
  closed captions off if they are omitted, so the tool reads the broadcast
  and sends its `contentDetails` back with only `latencyPreference`
  changed. The deprecated `enableLowLatency` flag, if present, is set to
  match (the API rejects a mismatch), and the deprecated
  `enableClosedCaptions` flag is dropped when `closedCaptionsType` carries
  the same setting. YouTube locks latency once a broadcast enters testing,
  so the tool refuses broadcasts that are not in the `created` or `ready`
  state, low/ultraLow on a broadcast with a stream delay, and ultraLow on a
  broadcast with closed captions. A broadcast's ID is the same as its
  video's ID.
- **`youtube_chat_moderator_add` is channel-wide.** It reads the
  broadcast's `snippet.liveChatId` and calls `liveChatModerators.insert`.
  Per the API reference, the moderator role applies to all live chats on
  the channel that owns the chat, not only that broadcast. It fails clearly
  when the broadcast has no live chat (chat disabled, or the broadcast has
  completed). The new moderator is identified by channel ID (`UC...`); a
  `@handle` is refused.
- **`youtube_chat_moderator_remove` deletes by moderator ID.** It takes
  the `id` from `youtube_chat_moderator_add`'s result and calls
  `liveChatModerators.delete` with it. If the ID is lost, calling
  `youtube_chat_moderator_add` again for the same channel is harmless and
  returns the same ID. The tool does not look the moderator up by channel:
  `liveChatModerators.list` can return no moderators for a chat even right
  after an insert succeeded, so a lookup cannot be relied on. The ID's
  format is checked locally; there is no resource to check ownership
  against first, so the API enforces it. The delete succeeds even when the
  channel is no longer a moderator, so a success result does not confirm
  the removal. Like adding, removal applies to every live chat on the
  channel.
- **Not available through the API, so no tools:** pinning a comment (see
  above), the live chat replay setting, and turning on automatic captions.
  Neither the `video` nor the `liveBroadcast` resource has a property for
  either setting; set them in YouTube Studio.

## Setup

### 1. Google Cloud project

1. Go to the [Google Cloud Console](https://console.cloud.google.com) and create (or pick) a project
2. Enable the **YouTube Data API v3** and the **YouTube Analytics API**
3. Create an **OAuth 2.0 Client ID** (Desktop app) and note the Client ID and Client Secret

### 2. Get a refresh token

Use the [OAuth 2.0 Playground](https://developers.google.com/oauthplayground) or your own
OAuth flow to obtain a refresh token with these scopes:

```
https://www.googleapis.com/auth/youtube.readonly
https://www.googleapis.com/auth/yt-analytics.readonly
```

Add this scope too if you want the **write tools** (the comment tools,
`youtube_video_update_description`, `youtube_video_update_metadata`,
`youtube_video_set_publish_time`, `youtube_video_set_thumbnail`, the upload, caption and playlist tools,
`youtube_broadcast_update`, `youtube_chat_moderator_add`, and
`youtube_chat_moderator_remove`) to work:

```
https://www.googleapis.com/auth/youtube.force-ssl
```

This is deliberately **opt-in, not requested by default.** Asking for a
write scope when the caller only wants analytics is a real cost — a wider
consent screen, and a token that can mutate a channel's public content
sitting around for a use case that never needed to. Request it only when
you actually intend to use the write tools. `force-ssl` alone covers every
write tool; some endpoints also accept broader scopes you may already hold
(see the table under "Write tools").

**Important:** at the Google account chooser, pick the **channel identity** you
want analytics for. Brand-account channels appear as their own entry, separate
from the user account that manages them — analytics are scoped to whichever
identity you authorize.

### 3. Write the credentials file

The server reads `<token-dir>/youtube-<slug>-credentials.json` (default token
dir: `~/.config/youtube-mcp/`). The slug is any name you choose — it lets one
machine hold tokens for several channels.

```json
{
  "client_id": "your-client-id",
  "client_secret": "your-client-secret",
  "refresh_token": "your-refresh-token",
  "scopes": ["https://www.googleapis.com/auth/youtube.readonly", "https://www.googleapis.com/auth/yt-analytics.readonly"]
}
```

The `scopes` field is optional but recommended: the write tools read it to
fail fast with an actionable message when a token lacks the scope a write
needs, instead of surfacing the API's opaque 403. Record whatever scopes
you actually requested when minting the token.

```bash
mkdir -p ~/.config/youtube-mcp && chmod 700 ~/.config/youtube-mcp
# create the file, then:
chmod 600 ~/.config/youtube-mcp/youtube-mychannel-credentials.json
```

How the file gets minted is up to you — a company-shared OAuth client, your own
script, the Playground token pasted by hand — the server only cares about the
three fields above.

### 4. Build and run

Not published to npm — build from source:

```bash
git clone https://github.com/dranem05/mcp-servers.git
cd mcp-servers/packages/youtube-mcp
npm install && npm run build
```

Or grab just this package without the rest of the repo:

```bash
npx degit dranem05/mcp-servers/packages/youtube-mcp youtube-mcp
cd youtube-mcp && npm install && npm run build
```

Register with your MCP client (Claude Code shown):

```json
{
  "mcpServers": {
    "youtube": {
      "command": "node",
      "args": ["/path/to/youtube-mcp/dist/index.js", "--slug", "mychannel"]
    }
  }
}
```

Add `--token-dir /some/dir` to read credentials from a non-default location.
The server starts fine before the credentials file exists (auth is lazy);
the first tool call reports exactly what's missing.

## Notes

- Analytics dates are in the channel's timezone; YouTube recomputes recent
  days, so values for the last day or two may drift slightly between queries.
- `youtube_weekly_metrics` is designed for "complete weeks only" ingestion:
  ignore rows flagged `partial` if you're appending to a durable dataset.
- `youtube_video_update_description`'s merge logic (the part that can
  silently destroy metadata if it's wrong) has a fixture test:
  `npm run build && npm test`. The fixture is a real `videos.list` response
  with identifying values replaced by placeholders; the test asserts that
  title, categoryId, tags, and defaultLanguage all survive a description
  change untouched — not just that the description itself changed.
- `youtube_video_update_metadata` and `youtube_broadcast_update` have the
  same kind of test: each builds its request body from a `videos.list` or
  `liveBroadcasts.list` fixture and asserts that every field it did not
  change is carried over byte-identical, including a description with
  zero-width characters, trailing spaces, and mixed-direction text. Each
  input guard has a test, and a handler-level test drives the tools through
  an MCP client to show invalid input is refused before any API call.

## License

MIT
