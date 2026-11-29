import { readFileSync } from 'node:fs';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import type { KnowledgeBase } from './kb.ts';

export const SERVER_NAME = 'markdown-kb';
/** Read from package.json, which sits one level above both src/ and dist/. */
export const SERVER_VERSION: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

function text(value: unknown) {
  return { content: [{ type: 'text' as const, text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
}

function notFound(path: string) {
  return { isError: true, content: [{ type: 'text' as const, text: `No note found at "${path}". Use list_notes or search_notes to discover paths.` }] };
}

/** Build the MCP server around a loaded knowledge base. */
export function createServer(kb: KnowledgeBase): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });

  server.registerTool(
    'search_notes',
    {
      title: 'Search notes',
      description:
        'Full-text search (BM25) across all Markdown notes. Titles, tags and headings rank higher than body text. Returns paths, scores and a snippet per hit.',
      inputSchema: z.object({
        query: z.string().min(1).describe('Free-text query, e.g. "sliding window redis"'),
        limit: z.number().int().min(1).max(50).default(10).describe('Maximum number of results'),
        tag: z.string().optional().describe('Only return notes carrying this tag'),
      }),
      annotations: { readOnlyHint: true },
    },
    async ({ query, limit, tag }) => text(kb.search(query, tag === undefined ? { limit } : { limit, tag })),
  );

  server.registerTool(
    'read_note',
    {
      title: 'Read note',
      description: 'Return the full Markdown body of one note plus its metadata (title, tags, headings, outgoing links).',
      inputSchema: z.object({ path: z.string().describe('Note path relative to the knowledge base root, e.g. "projects/api-gateway.md"') }),
      annotations: { readOnlyHint: true },
    },
    async ({ path }) => {
      const note = kb.get(path);
      if (!note) return notFound(path);
      const { body, ...meta } = note;
      return text({ ...meta, body });
    },
  );

  server.registerTool(
    'list_notes',
    {
      title: 'List notes',
      description: 'List every note (path, title, tags, word count, modified time), optionally filtered by tag.',
      inputSchema: z.object({ tag: z.string().optional().describe('Only include notes with this tag') }),
      annotations: { readOnlyHint: true },
    },
    async ({ tag }) =>
      text(kb.list(tag).map(({ path, title, tags, wordCount, modifiedAt }) => ({ path, title, tags, wordCount, modifiedAt }))),
  );

  server.registerTool(
    'get_backlinks',
    {
      title: 'Get backlinks',
      description: 'Find notes that link to the given note via [[wikilinks]] or relative Markdown links.',
      inputSchema: z.object({ path: z.string().describe('Path of the note being linked to') }),
      annotations: { readOnlyHint: true },
    },
    async ({ path }) => {
      if (!kb.get(path)) return notFound(path);
      return text(kb.backlinks(path).map(({ path: p, title }) => ({ path: p, title })));
    },
  );

  server.registerTool(
    'list_tags',
    {
      title: 'List tags',
      description: 'All tags in the knowledge base with the number of notes carrying each.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true },
    },
    async () => text(kb.tags()),
  );

  server.registerTool(
    'reindex',
    {
      title: 'Reindex',
      description: 'Re-scan the notes folder and rebuild the search index. Call after adding or editing notes.',
      inputSchema: z.object({}),
      annotations: { readOnlyHint: false, idempotentHint: true },
    },
    async () => {
      await kb.reload();
      return text({ notes: kb.size, loadedAt: kb.loadedAt?.toISOString() ?? null });
    },
  );

  server.registerResource(
    'note',
    new ResourceTemplate('note:///{+path}', {
      list: async () => ({
        resources: kb.list().map((n) => ({
          uri: `note:///${n.path}`,
          name: n.title,
          description: n.tags.length ? `Tags: ${n.tags.join(', ')}` : undefined,
          mimeType: 'text/markdown',
        })),
      }),
    }),
    { title: 'Markdown note', description: 'A single note from the knowledge base', mimeType: 'text/markdown' },
    async (uri, { path }) => {
      const rel = decodeURIComponent(Array.isArray(path) ? path.join('/') : String(path ?? ''));
      const note = kb.get(rel);
      if (!note) throw new Error(`No note found at "${rel}"`);
      return { contents: [{ uri: uri.href, mimeType: 'text/markdown', text: note.body }] };
    },
  );

  return server;
}
