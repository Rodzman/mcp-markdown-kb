# mcp-markdown-kb

An [MCP](https://modelcontextprotocol.io) server that turns any folder of
Markdown notes into a knowledge base an AI assistant can search and read.
Point it at your Obsidian vault, your `docs/` folder, or a pile of meeting
notes, and Claude can find the right note, follow links between notes, and
quote from them.

No database, no embeddings, no API keys: everything is indexed in memory at
startup with a small BM25 implementation written for this project, and kept
up to date as you edit notes.

## What it exposes

| Tool | What it does |
| --- | --- |
| `search_notes` | BM25 full-text search. Title, tags and headings are weighted above body text. Optional `tag` filter. Returns path, score and a snippet per hit. |
| `read_note` | Full body plus metadata: title, tags, headings, outgoing links (`links`, split into `wikilinks` and `markdownLinks`), word count, modified time. |
| `list_notes` | Every note, optionally filtered by tag. |
| `get_backlinks` | Notes that link to a given note through `[[wikilinks]]` or relative `.md` links. |
| `list_tags` | Tag cloud with counts. |
| `reindex` | Re-scan the whole folder. Rarely needed: changes are picked up automatically unless watching is off. |

Every note is also published as a resource at `note:///<relative/path.md>`
with `text/markdown` content, so clients that support resources can attach a
note directly to the conversation.

### Note format

Plain Markdown works as-is. The parser additionally understands:

- **Frontmatter** between `---` fences: `title`, `tags: [a, b]` or a `- item` list,
  and any other `key: value` pairs (kept in `frontmatter`). This is a small
  YAML subset, not a full YAML parser.
- **Inline tags**: Obsidian-style `#tag` and nested `#area/topic` anywhere in
  the body, merged with the frontmatter tags (lower-cased, deduplicated). A tag
  must start a line or follow whitespace or `(`, and cannot be only digits
  (`#2024` is not a tag). Fenced code blocks (```` ``` ```` and `~~~`), inline
  code and heading lines are ignored, so `## Notes #x` and `` `#include` `` add
  no tags.
- **Headings**: ATX (`## Heading`) and setext (a line underlined with `===` or
  `---`), following CommonMark. Lines inside fenced code blocks are never
  headings, so a `# comment` in a shell snippet is not one.
- **Titles**: frontmatter `title`, else the first heading, else the file name.
- **Links**: `[[Wiki links]]`, `[[Wiki links|alias]]`, `[[Note#heading]]`, and
  `[text](relative/path.md)`.
  - Wikilinks resolve by title, file name, or path from the root,
    case-insensitively.
  - Markdown links may point at names with spaces as `my%20note.md` or
    `<my note.md>`, and may carry a `"title"`.
  - Markdown links resolve relative to the folder of the note that contains
    them, as on GitHub: `[r](../rate.md)` in `sub/note.md` points at
    `rate.md`. A leading `/` means the root. If nothing exists at that path,
    the target is tried from the root, then by title or file name. A link that
    climbs above the root falls back to matching its file name.

Hidden folders and `node_modules` are skipped.

Search works in any script. Words are split with `Intl.Segmenter`, so text
written without spaces (Chinese, Japanese, Thai) is indexed too. Matching
ignores case and accents on Latin and Greek letters (`acao` finds `ação`);
Cyrillic letters such as `й` and `ё` are kept as they are. Common English and
Portuguese words (`the`, `de`, `para`, ...) are ignored.

### Known limitations

- **Chinese and Japanese word boundaries come from ICU's dictionary.** A
  query is split the same way as the notes, which usually lines up, but a
  word can occasionally be split differently in a short query than in a
  sentence, and the split may change with the ICU version of the runtime.
  Stopwords exist only for English and Portuguese.
- **Indented code blocks are not treated as code.** Links and `#tags` inside
  fenced code blocks (` ``` ` or `~~~`) and inline code are ignored, but a
  block indented with four spaces is read as ordinary text.
- **Only `.md` links are followed.** Markdown links to `.markdown` or `.MD`
  files are not recognised, although those files are indexed.

## Running it

Requires Node 22.18+.

```sh
npx -y @rodzman/mcp-markdown-kb ~/notes
# or: MARKDOWN_KB_DIR=~/notes npx -y @rodzman/mcp-markdown-kb
```

The server speaks MCP over stdio. Logs go to stderr so they never corrupt the
protocol stream.

The folder is watched while the server runs: when a note is created, edited,
renamed or deleted, only that note is re-read and the search index is updated
in place. If the list of notes changes (a note is added or removed, or its
title or tags change), the server sends `notifications/resources/list_changed`
to the client. Pass `--no-watch` (or set `MARKDOWN_KB_WATCH=0`) to turn this
off and use the `reindex` tool instead. If the system refuses to watch the
folder, for example because the Linux inotify watch limit is reached, the
server logs it to stderr and keeps running without watching.

### Claude Desktop

Add to `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "markdown-kb": {
      "command": "npx",
      "args": ["-y", "@rodzman/mcp-markdown-kb", "/absolute/path/to/notes"]
    }
  }
}
```

### Claude Code

```sh
claude mcp add markdown-kb -- npx -y @rodzman/mcp-markdown-kb /absolute/path/to/notes
```

Then ask things like "what do my notes say about rate limiting?" or "which
notes link to the API gateway design doc?".

### Over HTTP

The server can also speak MCP over Streamable HTTP, for clients that connect
to a URL instead of starting a process:

```sh
npx -y @rodzman/mcp-markdown-kb --http ~/notes
# [markdown-kb] listening on http://127.0.0.1:3000/mcp
```

| Option | Environment | Default |
| --- | --- | --- |
| `--http` | | off (stdio) |
| `--port <n>` | `MARKDOWN_KB_PORT` | `3000` |
| `--host <addr>` | `MARKDOWN_KB_HOST` | `127.0.0.1` |
| | `MARKDOWN_KB_TOKEN` | none |

- By default it listens on `127.0.0.1` only, so other machines cannot reach
  it. Requests whose `Host` or `Origin` header names anything other than
  `localhost`, `127.0.0.1` or `[::1]` get `403`, which stops web pages from
  reaching it through DNS rebinding.
- Set `MARKDOWN_KB_TOKEN` to require `Authorization: Bearer <token>` (the token
  is read from the environment, not from a flag, so it does not show up in
  `ps`). On any address other than loopback, such as `--host 0.0.0.0`, the
  token is required and the server will not start without it. The `Host`
  check is then skipped, and the token is the only protection: use HTTPS in
  front of it (a reverse proxy) if the traffic leaves your machine.
- Each client gets its own session (`Mcp-Session-Id`), and all sessions share
  one index. File changes reach every session as
  `notifications/resources/list_changed`.
- A session whose client has gone (no request or stream open) for 30 minutes
  is closed; its next request gets `404`, which under the MCP spec tells the
  client to start a new session. At most 100 sessions are open at once, and
  further clients get `503`. Both limits can be changed in the library
  (`sessionIdleMs`, `maxSessions`).
- `Ctrl+C` or `SIGTERM` closes the sessions and stops the server.

Claude Code:

```sh
claude mcp add --transport http markdown-kb http://127.0.0.1:3000/mcp
# with a token:
claude mcp add --transport http markdown-kb http://127.0.0.1:3000/mcp \
  --header "Authorization: Bearer $MARKDOWN_KB_TOKEN"
```

For Claude Desktop, keep the stdio configuration above. Its remote
connectors connect from Anthropic's cloud and need a public HTTPS URL, so
they cannot reach a server on `127.0.0.1`.

### From a clone

```sh
npm install
npm run build
node dist/cli.js ~/notes
```

## Using it as a library

The package also exports the pieces behind the server (ESM only). Install it
together with the MCP SDK if you want to use the SDK's transports directly:

```sh
npm install @rodzman/mcp-markdown-kb @modelcontextprotocol/sdk
```

```ts
import { KnowledgeBase, createServer, startHttpServer } from '@rodzman/mcp-markdown-kb';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

const kb = new KnowledgeBase('/path/to/notes');
await kb.load();

kb.search('sliding window', { tag: 'backend', limit: 5 });
kb.backlinks('rate-limiting.md');

// Keep the index up to date while the process runs:
// (log to stderr: with the stdio transport, stdout is the MCP channel)
const watcher = kb.watch({ onChange: ({ updated, removed }) => console.error(updated, removed) });
// ... watcher.close();
// Or re-read specific paths yourself: await kb.refresh(['new-note.md']);

// Or embed the MCP server in your own process:
await createServer(kb).connect(new StdioServerTransport());

// Or serve it over Streamable HTTP (one MCP server per session):
const http = await startHttpServer(kb, { port: 3000, token: process.env.MY_TOKEN });
console.error(http.url); // http://127.0.0.1:3000/mcp
// ... await http.close();
```

Also exported: `parseNote`, `parseFrontmatter`, `extractInlineTags`,
`fileStem`, `Bm25Index`, `tokenize`, `snippet`, `isLoopback`, `MCP_PATH`,
`SERVER_NAME`, `SERVER_VERSION` and the `Note`, `SearchResult`, `SearchOptions`,
`RefreshResult`, `WatchOptions`, `Watcher`, `HttpServer`, `HttpServerOptions`,
`SearchHit` and `Bm25Options` types.

## Development

```sh
npm run typecheck   # tsc over source and tests
npm test            # node --test, no test framework dependency
npm run build       # cleans and emits dist/
npm run dev -- ./test/fixtures/notes   # run from source, no build step
```

[Bun](https://bun.sh) works for local development too: `bun install`,
`bun test` and `bun src/cli.ts ./test/fixtures/notes` all run as-is, and CI
also runs the tests and the server on Bun. `package-lock.json` stays the
project's lockfile, so `bun.lock` is git-ignored. Releases are published with
`npm`, because `bun publish` cannot generate provenance statements.

Tests spin up the real server and a real MCP client joined by the SDK's
`InMemoryTransport`, so the protocol layer (schemas, tool listing, resource
templates) is exercised end to end without spawning a process.

### How the pieces fit

```
src/markdown.ts   parse one note: frontmatter, title, headings, tags, links
src/search.ts     tokenizer + BM25 index + snippet extraction
src/kb.ts         walk the folder, build the index, resolve links, backlinks
src/server.ts     McpServer: tools and the note:/// resource template
src/cli.ts        argument handling and the stdio transport
src/index.ts      library entry point (re-exports, no side effects)
```

Design notes:

- `read_note` and the resource handler only accept paths that resolve inside
  the root folder, so a client cannot read arbitrary files.
- Tools are annotated (`readOnlyHint`) so hosts can skip confirmation prompts
  for the read-only ones.
- Only two runtime dependencies: the MCP SDK and Zod (which the SDK uses for
  input validation and JSON Schema generation).

## Releasing

Publishing is done by GitHub Actions (`.github/workflows/publish.yml`):

1. Bump `version` in `package.json` (and `package-lock.json`, e.g. with
   `npm version 0.3.0 --no-git-tag-version`), update `CHANGELOG.md`, merge.
2. Publish a GitHub Release whose tag is `v` plus that version, e.g. `v0.3.0`.
   A release marked as pre-release is published under the npm `next` tag.

The workflow checks that the tag matches `package.json`, runs the full
check, and publishes with provenance through npm trusted publishing (OIDC),
so no npm token is stored in the repository. The package's settings on
npmjs.com must list this repository and `publish.yml` as a trusted publisher.

## License

MIT
