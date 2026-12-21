import { google } from "googleapis";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type YouTubeAuth = InstanceType<typeof google.auth.OAuth2>;

export interface LoadedCredentials {
  client: YouTubeAuth;
  // Scopes recorded in the credentials file at mint time. Write tools use
  // this for a fast, actionable pre-flight check instead of letting a
  // missing-scope call fail with an opaque 403 from the API.
  scopes: string[];
}

interface CredentialsFile {
  client_id: string;
  client_secret: string;
  refresh_token: string;
  // Written by the minting tools; not used (see loadAuth).
  token?: string;
  token_uri?: string;
  scopes?: string[];
}

// Lazy: the credentials file may not exist yet when the server is first
// registered. The server starts regardless; tool calls surface the
// missing-token error with the fix.
export function loadAuth(slug: string, tokenDir: string): LoadedCredentials {
  const credPath = join(tokenDir, `youtube-${slug}-credentials.json`);

  let raw: string;
  try {
    raw = readFileSync(credPath, "utf-8");
  } catch {
    throw new Error(
      `Credentials file not found: ${credPath}\nCreate it per the "Authentication" section of the youtube-mcp README (OAuth client + refresh token with at least the youtube.readonly and yt-analytics.readonly scopes; add youtube.force-ssl too if you want the write tools to work).`
    );
  }

  const creds: CredentialsFile = JSON.parse(raw);

  if (!creds.client_id || !creds.client_secret || !creds.refresh_token) {
    throw new Error(
      `Credentials file missing required fields (client_id, client_secret, refresh_token): ${credPath}`
    );
  }

  const client = new google.auth.OAuth2(creds.client_id, creds.client_secret);
  // Only the refresh token is used. The file's access token carries no
  // expiry, and the OAuth client treats a token without one as never
  // expiring: calls made outside the googleapis client (the upload tools'
  // own requests) would keep sending it after it lapsed. With no access
  // token set, the first call mints a fresh one with its expiry, and the
  // client refreshes it from then on.
  client.setCredentials({ refresh_token: creds.refresh_token });

  return { client, scopes: creds.scopes ?? [] };
}
