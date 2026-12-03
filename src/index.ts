/**
 * Library entry point. The `mcp-markdown-kb` binary lives in `cli.ts`; this
 * module has no side effects and can be imported to embed the knowledge base
 * or the MCP server in another program.
 */
export {
  KnowledgeBase,
  type RefreshResult,
  type SearchOptions,
  type SearchResult,
  type WatchOptions,
  type Watcher,
} from './kb.ts';
export { createServer, SERVER_NAME, SERVER_VERSION } from './server.ts';
export { isLoopback, MCP_PATH, startHttpServer, type HttpServer, type HttpServerOptions } from './http.ts';
export { extractInlineTags, fileStem, parseFrontmatter, parseNote, type Note } from './markdown.ts';
export { Bm25Index, snippet, tokenize, type Bm25Options, type SearchHit } from './search.ts';
