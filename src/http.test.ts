import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { request } from 'node:http';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { ResourceListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { isLoopback, startHttpServer, type HttpServer } from './http.ts';
import { firstText, loadFixtureKb } from './test-helpers.ts';
import type { KnowledgeBase } from './kb.ts';

const CLI = fileURLToPath(new URL('./cli.ts', import.meta.url));
const INITIALIZE = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'raw', version: '0' } },
};

/** POST with full control over headers (fetch does not let you set Host). Resolves with the status code. */
function post(url: string, body: string, headers: Record<string, string> = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const req = request(
      url,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
      },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

async function connect(url: string, headers: Record<string, string> = {}): Promise<Client> {
  const client = new Client({ name: 'http-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return client;
}

/** Reject if `promise` takes longer than `ms`, so a missing event fails the test instead of hanging it. */
function within<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

describe('isLoopback', () => {
  it('accepts loopback names and addresses only', () => {
    for (const host of ['localhost', 'LOCALHOST', '127.0.0.1', '127.1.2.3', '::1', '[::1]']) assert.ok(isLoopback(host), host);
    for (const host of ['0.0.0.0', '::', '192.168.0.10', 'example.com', 'localhost.evil.example', '']) {
      assert.ok(!isLoopback(host), host);
    }
  });
});

describe('HTTP server on a loopback address', () => {
  let kb: KnowledgeBase;
  let http: HttpServer;

  before(async () => {
    kb = await loadFixtureKb();
    http = await startHttpServer(kb, { port: 0 });
  });

  after(() => http.close());

  it('listens on 127.0.0.1 at /mcp and serves the tools', async () => {
    assert.match(http.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    const client = await connect(http.url);
    try {
      const { tools } = await client.listTools();
      assert.ok(tools.some((t) => t.name === 'search_notes'));
      const result = await client.callTool({ name: 'search_notes', arguments: { query: 'redis', limit: 1 } });
      assert.match(firstText(result), /redis-notes\.md/);
    } finally {
      await client.close();
    }
  });

  it('blocks DNS rebinding: a foreign Host or Origin gets 403', async () => {
    const body = JSON.stringify(INITIALIZE);
    assert.equal(await post(http.url, body, { host: 'evil.example' }), 403);
    assert.equal(await post(http.url, body, { origin: 'http://evil.example' }), 403);
    assert.equal(await post(http.url, body, { origin: 'null' }), 403);
    assert.equal(await post(http.url, body, { host: 'localhost', origin: 'http://localhost:5173' }), 200);
  });

  it('answers 404 outside /mcp and for unknown sessions, 400 without a session or with bad JSON', async () => {
    assert.equal(await post(http.url.replace('/mcp', '/other'), JSON.stringify(INITIALIZE)), 404);
    const list = JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal(await post(http.url, list), 400);
    assert.equal(await post(http.url, list, { 'mcp-session-id': 'no-such-session' }), 404);
    assert.equal(await post(http.url, '{not json'), 400);
  });

  it('rejects bodies over 4 MB with 413', async () => {
    assert.equal(await post(http.url, JSON.stringify({ pad: 'x'.repeat(5 * 1024 * 1024) })), 413);
  });

  it('keeps one session per client, notifies each of list changes, and closes them', async () => {
    const before = http.sessions;
    const a = await connect(http.url);
    const b = await connect(http.url);
    try {
      assert.equal(http.sessions, before + 2);
      const notified = [a, b].map(
        (client) =>
          new Promise<void>((resolve) => client.setNotificationHandler(ResourceListChangedNotificationSchema, () => resolve())),
      );
      // The notification travels on each client's GET stream; give the streams a moment to open.
      await a.listTools();
      await b.listTools();
      http.sendResourceListChanged();
      await within(Promise.all(notified), 5000, 'resources/list_changed on both sessions');
    } finally {
      await (a.transport as StreamableHTTPClientTransport).terminateSession();
      await (b.transport as StreamableHTTPClientTransport).terminateSession();
      await a.close();
      await b.close();
    }
    assert.equal(http.sessions, before);
  });
});

describe('HTTP session limits', () => {
  it('closes a session once its client is gone for sessionIdleMs, but not while its stream is open', async () => {
    const http = await startHttpServer(await loadFixtureKb(), { port: 0, sessionIdleMs: 300 });
    try {
      const live = await connect(http.url);
      const gone = await connect(http.url);
      await live.listTools();
      await gone.listTools();
      // Close without DELETE, as a crashed client would: the session is left behind.
      await gone.close();
      assert.equal(http.sessions, 2);
      await new Promise((resolve) => setTimeout(resolve, 800));
      assert.equal(http.sessions, 1, 'the abandoned session expires');
      // The live client kept its GET stream open the whole time, so its session survives.
      const { tools } = await live.listTools();
      assert.ok(tools.length > 0);
      await live.close();
    } finally {
      await http.close();
    }
  });

  it('answers 503 to initialize beyond maxSessions, and rejects bad limits', async () => {
    const kb = await loadFixtureKb();
    await assert.rejects(startHttpServer(kb, { port: 0, maxSessions: 0 }), /Invalid maxSessions/);
    await assert.rejects(startHttpServer(kb, { port: 0, sessionIdleMs: 0 }), /Invalid sessionIdleMs/);
    const http = await startHttpServer(kb, { port: 0, maxSessions: 1 });
    try {
      const client = await connect(http.url);
      assert.equal(await post(http.url, JSON.stringify(INITIALIZE)), 503);
      await (client.transport as StreamableHTTPClientTransport).terminateSession();
      await client.close();
      assert.equal(await post(http.url, JSON.stringify(INITIALIZE)), 200);
    } finally {
      await http.close();
    }
  });
});

describe('HTTP server with a token', () => {
  let http: HttpServer;
  const token = 'test-token-123';

  before(async () => {
    // 0.0.0.0 is not loopback: Host is not checked, but the token is required.
    http = await startHttpServer(await loadFixtureKb(), { host: '0.0.0.0', port: 0, token });
  });

  after(() => http.close());

  it('refuses to listen beyond loopback without a token, and rejects bad ports', async () => {
    const kb = await loadFixtureKb();
    await assert.rejects(startHttpServer(kb, { host: '0.0.0.0', port: 0 }), /MARKDOWN_KB_TOKEN/);
    await assert.rejects(startHttpServer(kb, { port: 70000 }), /Invalid port/);
  });

  it('answers 401 without the right bearer token', async () => {
    const url = http.url.replace('0.0.0.0', '127.0.0.1');
    const body = JSON.stringify(INITIALIZE);
    assert.equal(await post(url, body), 401);
    assert.equal(await post(url, body, { authorization: 'Bearer wrong' }), 401);
    assert.equal(await post(url, body, { authorization: token }), 401);
    assert.equal(await post(url, body, { authorization: `Bearer ${token}`, host: 'my-server.lan:3000' }), 200);
  });

  it('serves clients that send the token', async () => {
    const client = await connect(http.url.replace('0.0.0.0', '127.0.0.1'), { authorization: `Bearer ${token}` });
    try {
      const { resources } = await client.listResources();
      assert.ok(resources.length > 0);
    } finally {
      await client.close();
    }
  });
});

describe('CLI --http', () => {
  const FIXTURES = fileURLToPath(new URL('../test/fixtures/notes/', import.meta.url));

  /** The caller's environment without MARKDOWN_KB_* settings, so a local token, host or port cannot change the test. */
  function cleanEnv(): NodeJS.ProcessEnv {
    return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('MARKDOWN_KB_')));
  }

  /** Run the CLI and collect its stderr until it exits. */
  async function run(args: string[]): Promise<{ code: number | null; stderr: string }> {
    const child = spawn(process.execPath, [CLI, ...args], { stdio: ['ignore', 'ignore', 'pipe'], env: cleanEnv() });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    try {
      const [code] = await within(once(child, 'exit'), 10000, 'the CLI to exit');
      return { code: code as number | null, stderr };
    } finally {
      // On a timeout the child is still running; it must not keep the test runner alive.
      child.kill('SIGKILL');
    }
  }

  it('rejects --port without --http, and a non-loopback --host without a token', async () => {
    const noHttp = await run(['--port', '3000', FIXTURES]);
    assert.equal(noHttp.code, 2);
    assert.match(noHttp.stderr, /need --http/);
    const exposed = await run(['--http', '--host', '0.0.0.0', '--port', '0', FIXTURES]);
    assert.equal(exposed.code, 1);
    assert.match(exposed.stderr, /MARKDOWN_KB_TOKEN/);
  });

  it('serves over HTTP with stdin closed, and stops on SIGTERM', async () => {
    // stdin is closed from the start, as for a background service: that must not stop the server.
    const child = spawn(process.execPath, [CLI, '--http', '--port', '0', FIXTURES], {
      stdio: ['ignore', 'ignore', 'pipe'],
      env: cleanEnv(),
    });
    let stderr = '';
    const listening = new Promise<string>((resolve) => {
      child.stderr.on('data', (chunk: Buffer) => {
        stderr += chunk.toString();
        const url = /listening on (\S+)/.exec(stderr)?.[1];
        if (url) resolve(url);
      });
    });
    const exited = once(child, 'exit');
    try {
      const url = await within(listening, 10000, 'the CLI to listen');
      const client = await connect(url);
      const { tools } = await client.listTools();
      assert.ok(tools.length > 0);
      await client.close();
      child.kill('SIGTERM');
      const [code] = await within(exited, 5000, 'the CLI to stop');
      assert.equal(code, 0);
    } finally {
      child.kill('SIGKILL');
    }
  });
});
