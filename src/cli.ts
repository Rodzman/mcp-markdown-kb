#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { startHttpServer } from './http.ts';
import { KnowledgeBase, type Watcher } from './kb.ts';
import { createServer } from './server.ts';

const USAGE = `usage: mcp-markdown-kb [--no-watch] [--http [--port 3000] [--host 127.0.0.1]] <notes-dir>

  <notes-dir>      folder of Markdown notes (or set MARKDOWN_KB_DIR)
  --no-watch       do not reindex when files change (or MARKDOWN_KB_WATCH=0)
  --http           serve MCP over Streamable HTTP at /mcp instead of stdio
  --port <n>       HTTP port, default 3000 (or MARKDOWN_KB_PORT)
  --host <addr>    HTTP address, default 127.0.0.1 (or MARKDOWN_KB_HOST)

  MARKDOWN_KB_TOKEN  bearer token for HTTP; required when --host is not a loopback address
`;

const fail = (message: string): never => {
  process.stderr.write(`${message}\n\n${USAGE}`);
  process.exit(2);
};

let parsed;
try {
  parsed = parseArgs({
    options: {
      'no-watch': { type: 'boolean' },
      http: { type: 'boolean' },
      port: { type: 'string' },
      host: { type: 'string' },
    },
    allowPositionals: true,
  });
} catch (error) {
  fail((error as Error).message);
}
const { values, positionals } = parsed as NonNullable<typeof parsed>;

const dir = positionals[0] ?? process.env['MARKDOWN_KB_DIR'];
if (!dir) fail('missing <notes-dir>');
const watchEnabled = !values['no-watch'] && !/^(0|false|no|off)$/i.test(process.env['MARKDOWN_KB_WATCH'] ?? '');

const portText = values.port ?? process.env['MARKDOWN_KB_PORT'];
const host = values.host ?? process.env['MARKDOWN_KB_HOST'];
if (!values.http && (values.port !== undefined || values.host !== undefined)) fail('--port and --host need --http');
const port = portText === undefined ? undefined : Number(portText);
if (port !== undefined && (!/^\d+$/.test(portText ?? '') || port > 65535)) fail(`invalid port: ${portText}`);

// stdout is the MCP channel in stdio mode; all logging goes to stderr.
const log = (message: string) => process.stderr.write(`[markdown-kb] ${message}\n`);

const kb = new KnowledgeBase(dir as string);
await kb.load();
log(`indexed ${kb.size} notes from ${kb.root}`);

/** Where to send `resources/list_changed`: the stdio server, or every HTTP session. */
let notifyListChanged: () => void = () => {};

let watcher: Watcher | undefined;
if (watchEnabled) {
  try {
    watcher = kb.watch({
      onChange: (result) => {
        log(`reindexed: ${result.updated.length} updated, ${result.removed.length} removed`);
        if (result.listChanged) notifyListChanged();
      },
      onError: (error) => log(`watch error: ${(error as Error).message ?? String(error)}`),
    });
    log('watching for changes (disable with --no-watch)');
  } catch (error) {
    log(`cannot watch ${kb.root}: ${(error as Error).message}. Use the reindex tool after editing notes.`);
  }
}

if (values.http) {
  let http;
  try {
    http = await startHttpServer(kb, {
      ...(host !== undefined && { host }),
      ...(port !== undefined && { port }),
      ...(process.env['MARKDOWN_KB_TOKEN'] && { token: process.env['MARKDOWN_KB_TOKEN'] }),
    });
  } catch (error) {
    log(`cannot start HTTP server: ${(error as Error).message}`);
    watcher?.close();
    process.exit(1);
  }
  notifyListChanged = () => http.sendResourceListChanged();
  log(`listening on ${http.url}${process.env['MARKDOWN_KB_TOKEN'] ? ' (token required)' : ''}`);

  const shutdown = () => {
    watcher?.close();
    void http.close().then(() => process.exit(0));
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
} else {
  const server = createServer(kb);
  notifyListChanged = () => server.sendResourceListChanged();

  // The client closing stdin ends the session. The watcher would otherwise keep
  // the process alive, so stop it and let the process exit.
  process.stdin.once('end', () => {
    watcher?.close();
    void server.close();
  });

  await server.connect(new StdioServerTransport());
}
