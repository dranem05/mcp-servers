import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { UploadStore, type UploadRecord } from "./upload-state.js";

const dir = mkdtempSync(join(tmpdir(), "youtube-mcp-state-"));
after(() => rmSync(dir, { recursive: true, force: true }));

// Writes `count` records tagged `tag` from a separate Node process.
function writer(statePath: string, tag: string, count: number): Promise<void> {
  const moduleUrl = new URL("./upload-state.js", import.meta.url).href;
  const code =
    `const { UploadStore } = await import(${JSON.stringify(moduleUrl)});` +
    `const s = new UploadStore(process.env.STATE_PATH);` +
    `for (let i = 0; i < Number(process.env.COUNT); i++) s.put({ uploadId: process.env.TAG + "-" + i });`;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], {
      env: { ...process.env, STATE_PATH: statePath, TAG: tag, COUNT: String(count) },
      stdio: ["ignore", "ignore", "inherit"],
    });
    child.on("error", reject);
    child.on("exit", (code) => (code === 0 ? resolve() : reject(new Error(`writer ${tag} exited ${code}`))));
  });
}

test("two processes writing the state file at once lose no record", async () => {
  const statePath = join(dir, "race", "uploads.json");
  await Promise.all([writer(statePath, "a", 200), writer(statePath, "b", 200)]);
  const ids = new Set(new UploadStore(statePath).load().map((r) => r.uploadId));
  assert.equal(ids.size, 400);
  assert.ok(!existsSync(`${statePath}.lock`), "the lock is released");
});

test("a lock left by a dead process is recovered once it is old enough", () => {
  const statePath = join(dir, "stale", "uploads.json");
  const store = new UploadStore(statePath);
  store.put({ uploadId: "first" } as UploadRecord);
  writeFileSync(`${statePath}.lock`, "");
  const old = new Date(Date.now() - 60_000);
  utimesSync(`${statePath}.lock`, old, old);
  store.put({ uploadId: "second" } as UploadRecord);
  assert.deepEqual(
    store.load().map((r) => r.uploadId),
    ["first", "second"]
  );
  assert.ok(!existsSync(`${statePath}.lock`));
});
