# @dranem05/youtube-mcp

MCP server for YouTube channels: analytics (channel stats, raw
[YouTube Analytics API](https://developers.google.com/youtube/analytics)
queries, weekly Mon–Sun rollups) plus a small set of write tools for
comments, video metadata, thumbnails, and live broadcasts.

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
| `youtube_video_get` | Read a video's current metadata (title, description length, categoryId, privacyStatus, publishAt, made-for-kids flags, recordingDate, live-stream times and active chat ID). Read-only; use it to verify any write. |
| `youtube_video_update_metadata` | Change any of title, privacyStatus, categoryId, selfDeclaredMadeForKids, recordingDate without disturbing anything else. Write tool. |
| `youtube_video_set_thumbnail` | Upload a local JPEG or PNG (up to 2 MiB) as a video's custom thumbnail. Write tool. |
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
| `youtube_video_set_thumbnail` | `thumbnails.set` (media upload) | n/a | `youtube`, `youtube.force-ssl`, `youtubepartner`, `youtube.upload` |
| `youtube_broadcast_update` | `liveBroadcasts.update` | `contentDetails` | `youtube`, `youtube.force-ssl` |
| `youtube_chat_moderator_add` | `liveChatModerators.insert` | `snippet` | `youtube`, `youtube.force-ssl` |
| `youtube_chat_moderator_remove` | `liveChatModerators.delete` | n/a (delete takes a moderator ID) | `youtube`, `youtube.force-ssl` |

- **No pin tool, on purpose.** The Data API has no endpoint to pin a
  comment (`comments.setModerationStatus` is comment moderation, a
  different thing — it does not pin). Pinning is a YouTube Studio-only
  action; if you need a comment pinned, post it with `youtube_comment_post`
  and pin it by hand afterward.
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
  or unlisted (that would silently cancel the schedule).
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
`youtube_video_set_thumbnail`, `youtube_broadcast_update`,
`youtube_chat_moderator_add`, and `youtube_chat_moderator_remove`) to work:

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
