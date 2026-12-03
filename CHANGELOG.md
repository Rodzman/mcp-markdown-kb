# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Optional Streamable HTTP transport: `--http` with `--port` (default 3000)
  and `--host` (default `127.0.0.1`), serving MCP at `/mcp`. One session per
  client; idle sessions close after 30 minutes, and at most 100 are open
  at once. On loopback, requests with a foreign `Host` or `Origin` are refused
  (DNS rebinding). `MARKDOWN_KB_TOKEN` requires a bearer token, and is
  mandatory on non-loopback addresses. Library: `startHttpServer()`.
- The notes folder is watched while the server runs. Created, edited, renamed
  and deleted notes are re-read one by one and the index is updated in place.
  Clients get `notifications/resources/list_changed` when the note list
  changes. Turn it off with `--no-watch` or `MARKDOWN_KB_WATCH=0`.
- `KnowledgeBase.watch()` and `KnowledgeBase.refresh(paths)`, with the
  `RefreshResult`, `WatchOptions` and `Watcher` types.

### Changed

- Search indexes every script: Cyrillic, Greek, Arabic, Hebrew, Devanagari,
  Korean, and Chinese, Japanese and Thai (split into words with
  `Intl.Segmenter`). Before, only `a-z` and `0-9` were indexed. Result order
  can change for existing knowledge bases.
- Accents are stripped from Latin and Greek letters only; Cyrillic `й` and `ё`
  are kept.
- Common Portuguese words (`de`, `para`, `com`, ...) are ignored in search,
  alongside the English list.

### Fixed

- Snippets now centre on accented words when the query has no accents
  (`acao` finds `Ação`), and on whole words only.
- `[[wikilinks]]` and `[text](note.md)` links inside fenced code blocks and
  inline code are no longer counted in `links` or in backlinks. Links in
  headings still count.

## [0.2.1] - 2026-12-01

No changes to the library or the server.

### Changed

- Releases are published with npm trusted publishing (OIDC) instead of an
  npm token.
- CI also runs the tests and the MCP server on Bun.

## [0.2.0] - 2026-12-01

First version published to npm.

### Added

- Obsidian-style inline `#tags` (including nested `#area/topic`), merged with
  frontmatter tags. Tags in fenced code, inline code and headings are ignored.
- Setext headings (`===` / `---` underlines).
- Markdown links to names with spaces (`my%20note.md`, `<my note.md>`) and
  links with a `"title"`.
- `Note.wikilinks` and `Note.markdownLinks`, alongside `Note.links`.
- `KnowledgeBase.resolveMarkdownLink(target, fromPath)`.
- Library entry point: `import { KnowledgeBase, createServer } from '@rodzman/mcp-markdown-kb'`.
- `npx -y @rodzman/mcp-markdown-kb <notes-dir>` usage.
- CI on Node 22, 24 and 26; npm publishing from GitHub Releases.

### Changed

- Markdown links resolve relative to the linking note's folder, with
  fallbacks to the root, title or file name. Wikilinks stay global.
- The MCP server reports the version from `package.json`.
- Dependencies: `@modelcontextprotocol/sdk` 1.32.2, `zod` 4.6.7,
  `typescript` 7.0.2, `@types/node` 26.

### Fixed

- `[text](../note.md)` from a note in a subfolder did not resolve, so
  `get_backlinks` missed it.
- `# comments` inside fenced code blocks were treated as headings and could
  become a note's title.
- A closing `#` sequence without a preceding space was stripped
  (`# Learn C#` became `Learn C`).
- `npm run build` now clears `dist/` first, so stale files are not packed.
- Security advisories in dependencies (`npm audit` reports none).

## [0.1.0]

Initial version (not published to npm).
