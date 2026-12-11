# MCP Servers

A collection of [Model Context Protocol](https://modelcontextprotocol.io) (MCP) servers for connecting AI assistants to productivity services.

## Packages

| Package | Description | npm |
|---|---|---|
| [@dranem05/google-tasks-mcp](packages/google-tasks-mcp) | Google Tasks via the Google Tasks API | `npx @dranem05/google-tasks-mcp` |
| [@dranem05/microsoft-todo-mcp](packages/microsoft-todo-mcp) | Microsoft To Do via the Microsoft Graph API | `npx @dranem05/microsoft-todo-mcp` |
| [@dranem05/youtube-mcp](packages/youtube-mcp) | YouTube channel analytics via the YouTube Data + Analytics APIs | build from source (see package README) |
| [@dranem05/instagram-mcp](packages/instagram-mcp) | Instagram professional-account insights, plus publishing a feed image or Story, via the Instagram API with Unified Login | build from source (see package README) |

## Development

```bash
# Install all dependencies
npm install

# Build all packages
npm run build
```

## License

MIT
