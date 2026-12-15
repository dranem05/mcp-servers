#!/usr/bin/env node
import { program } from "commander";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { createServer } from "./server.js";
import { runSaveToken } from "./save-token.js";
import { assertSlug } from "./credentials.js";
import { DEFAULT_API_VERSION, FetchLike } from "./graph.js";

const DEFAULT_TOKEN_DIR = join(homedir(), ".config", "instagram-mcp");
const realFetch: FetchLike = (url, init) => fetch(url, init);

interface CommonOpts {
  slug?: string;
  tokenDir: string;
  apiVersion: string;
  account?: string;
  expiresAt?: string;
}

// Exits with a usage error unless the slug is present and well formed.
function checkSlug(slug: string | undefined): string {
  if (!slug) program.error("error: required option '--slug <slug>' not specified");
  try {
    assertSlug(slug);
  } catch (e) {
    program.error(`error: ${(e as Error).message}`);
  }
  return slug;
}

program
  .name("instagram-mcp")
  .description("Instagram MCP server for Instagram professional accounts (account, media, stories, insights; publish a feed image, Story or Reel; comment on own media)")
  // Root options must come before a subcommand name, so save-token's own
  // options don't collide with them.
  .enablePositionalOptions()
  .option("--slug <slug>", "Account slug (names the credentials file: instagram-<slug>-credentials.json)")
  .option("--token-dir <dir>", "Directory containing credentials files", DEFAULT_TOKEN_DIR)
  .option("--api-version <version>", "Graph API version", DEFAULT_API_VERSION)
  .action(async (opts: CommonOpts) => {
    const slug = checkSlug(opts.slug);
    const shutdown = (): never => process.exit(0);
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);

    // Credentials are read on each tool call, so the server registers
    // cleanly before a token has been saved.
    const server = createServer({
      slug,
      tokenDir: opts.tokenDir,
      tokenDirIsDefault: opts.tokenDir === DEFAULT_TOKEN_DIR,
      apiVersion: opts.apiVersion,
      fetch: realFetch,
      now: () => new Date(),
    });
    await server.connect(new StdioServerTransport());
  });

program
  .command("save-token")
  .description("Read an access token from stdin, check which Instagram account it reads, and store it (e.g. pbpaste | instagram-mcp save-token --slug mine)")
  .requiredOption("--slug <slug>", "Account slug (names the credentials file)")
  .option("--account <username-or-id>", "Which Instagram account to use, when the token can read more than one")
  .option("--expires-at <date>", "When the token expires (YYYY-MM-DD or ISO 8601); leave out if it never expires")
  .option("--token-dir <dir>", "Directory for credentials files", DEFAULT_TOKEN_DIR)
  .option("--api-version <version>", "Graph API version", DEFAULT_API_VERSION)
  .action(async (opts: CommonOpts) => {
    const slug = checkSlug(opts.slug);
    process.exitCode = await runSaveToken(
      {
        slug,
        tokenDir: opts.tokenDir,
        apiVersion: opts.apiVersion,
        account: opts.account,
        expiresAt: opts.expiresAt,
        fetch: realFetch,
        now: () => new Date(),
      },
      {
        stdin: process.stdin,
        out: (line) => process.stdout.write(`${line}\n`),
        err: (line) => process.stderr.write(`${line}\n`),
      }
    );
  });

await program.parseAsync();
