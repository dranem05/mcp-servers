import { API_BASE } from "./http.js";

const NOTHING_SENT = "Nothing was sent.";

// Playlist IDs: URL-safe base64 characters, typically a two-letter prefix
// (PL, UU, FL...) and 16 to 32 more characters.
const PLAYLIST_ID_RE = /^[A-Za-z0-9_-]{10,64}$/;

export function assertPlaylistId(value: string): void {
  if (!PLAYLIST_ID_RE.test(value)) {
    throw new Error(`playlistId must be a YouTube playlist ID (10-64 letters, digits, - or _), got: ${JSON.stringify(value)}. ${NOTHING_SENT}`);
  }
}

export function playlistItemsListUrl(playlistId: string, videoId: string): string {
  return `${API_BASE}/youtube/v3/playlistItems?${new URLSearchParams({ part: "snippet", playlistId, videoId, maxResults: "50" })}`;
}

export function playlistItemInsert(playlistId: string, videoId: string, position: number | undefined) {
  return {
    url: `${API_BASE}/youtube/v3/playlistItems?${new URLSearchParams({ part: "snippet" })}`,
    body: {
      snippet: {
        playlistId,
        resourceId: { kind: "youtube#video", videoId },
        ...(position !== undefined ? { position } : {}),
      },
    },
  };
}
