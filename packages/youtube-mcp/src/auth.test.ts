import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAuth } from "./auth.js";

const dir = mkdtempSync(join(tmpdir(), "youtube-mcp-auth-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("a stored access token without an expiry is not used, so the first call mints a fresh one", () => {
  writeFileSync(
    join(dir, "youtube-x-credentials.json"),
    JSON.stringify({ client_id: "id", client_secret: "secret", refresh_token: "refresh", token: "stale-access-token", scopes: ["s"] })
  );
  const { client, scopes } = loadAuth("x", dir);
  assert.equal(client.credentials.refresh_token, "refresh");
  assert.equal(client.credentials.access_token, undefined);
  assert.deepEqual(scopes, ["s"]);
});
