#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { KnowledgeBase, type Watcher } from './kb.ts';
import { createServer } from './server.ts';

const USAGE = 'usage: mcp-markdown-kb [--no-watch] <notes-dir>   (or set MARKDOWN_KB_DIR; MARKDOWN_KB_WATCH=0 disables watching)\n';

let parsed;
try {
  parsed = parseArgs({ options: { 'no-watch': { type: 'boolean' } }, allowPositionals: true });
} catch (error) {
  process.stderr.write(`${(error as Error).message}\n${USAGE}`);
  process.exit(2);
}

const dir = parsed.positionals[0] ?? process.env['MARKDOWN_KB_DIR'];
if (!dir) {
  process.stderr.write(USAGE);
  process.exit(2);
}
const watchEnabled = !parsed.values['no-watch'] && !/^(0|false|no|off)$/i.test(process.env['MARKDOWN_KB_WATCH'] ?? '');

// stdout is the MCP channel; all logging goes to stderr.
const log = (message: string) => process.stderr.write(`[markdown-kb] ${message}\n`);

const kb = new KnowledgeBase(dir);
await kb.load();
log(`indexed ${kb.size} notes from ${kb.root}`);

const server = createServer(kb);

let watcher: Watcher | undefined;
if (watchEnabled) {
  try {
    watcher = kb.watch({
      onChange: (result) => {
        log(`reindexed: ${result.updated.length} updated, ${result.removed.length} removed`);
        if (result.listChanged) server.sendResourceListChanged();
      },
      onError: (error) => log(`watch error: ${(error as Error).message ?? String(error)}`),
    });
    log('watching for changes (disable with --no-watch)');
  } catch (error) {
    log(`cannot watch ${kb.root}: ${(error as Error).message}. Use the reindex tool after editing notes.`);
  }
}

// The client closing stdin ends the session. The watcher would otherwise keep
// the process alive, so stop it and let the process exit.
process.stdin.once('end', () => {
  watcher?.close();
  void server.close();
});

await server.connect(new StdioServerTransport());
