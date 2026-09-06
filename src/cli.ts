#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { KnowledgeBase } from './kb.ts';
import { createServer } from './server.ts';

const dir = process.argv[2] ?? process.env['MARKDOWN_KB_DIR'];
if (!dir) {
  process.stderr.write('usage: mcp-markdown-kb <notes-dir>   (or set MARKDOWN_KB_DIR)\n');
  process.exit(2);
}

const kb = new KnowledgeBase(dir);
await kb.load();
// stdout is the MCP channel; all logging goes to stderr.
process.stderr.write(`[markdown-kb] indexed ${kb.size} notes from ${kb.root}\n`);

const server = createServer(kb);
await server.connect(new StdioServerTransport());
