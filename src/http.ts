import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer as createHttpServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { KnowledgeBase } from './kb.ts';
import { createServer } from './server.ts';

export interface HttpServerOptions {
  /** Address to listen on. Default `127.0.0.1`. */
  readonly host?: string;
  /** Port to listen on. Default 3000; `0` picks a free port. */
  readonly port?: number;
  /**
   * Bearer token clients must send as `Authorization: Bearer <token>`.
   * Optional on a loopback address, required on any other address.
   */
  readonly token?: string;
  /**
   * Close a session after this many milliseconds with no open request or
   * stream, so clients that vanish without ending their session do not pile
   * up. Default 30 minutes.
   */
  readonly sessionIdleMs?: number;
  /** Most sessions open at once; further initialize requests get 503. Default 100. */
  readonly maxSessions?: number;
}

export interface HttpServer {
  /** The MCP endpoint, e.g. `http://127.0.0.1:3000/mcp`. */
  readonly url: string;
  /** Number of open MCP sessions. */
  readonly sessions: number;
  /** Send `notifications/resources/list_changed` to every open session. */
  sendResourceListChanged(): void;
  /** Close every session and stop listening. */
  close(): Promise<void>;
}

/** Path of the MCP endpoint. */
export const MCP_PATH = '/mcp';
/** Largest request body accepted, in bytes. */
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_SESSION_IDLE_MS = 30 * 60 * 1000;
const DEFAULT_MAX_SESSIONS = 100;
/** Host names a browser can only reach on this machine. */
const LOOPBACK_NAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

/** True for addresses that only accept connections from this machine. */
export function isLoopback(host: string): boolean {
  return LOOPBACK_NAMES.has(host.toLowerCase()) || /^127(?:\.\d{1,3}){3}$/.test(host);
}

interface Session {
  readonly transport: StreamableHTTPServerTransport;
  readonly server: McpServer;
  /** Requests and streams of this session still open. */
  active: number;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
}

class HttpError extends Error {
  // A plain field, not a constructor parameter property: Node's type stripping rejects those.
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * Serve the knowledge base over MCP Streamable HTTP, one MCP server per
 * session, all sharing `kb`. Listening on a loopback address (the default)
 * rejects requests whose `Host` or `Origin` names another site, which blocks
 * DNS rebinding from web pages. Any other address requires a token.
 */
export async function startHttpServer(kb: KnowledgeBase, options: HttpServerOptions = {}): Promise<HttpServer> {
  const host = options.host ?? '127.0.0.1';
  const port = options.port ?? 3000;
  const token = options.token || undefined;
  const sessionIdleMs = options.sessionIdleMs ?? DEFAULT_SESSION_IDLE_MS;
  const maxSessions = options.maxSessions ?? DEFAULT_MAX_SESSIONS;
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error(`Invalid port: ${port}`);
  if (!(sessionIdleMs > 0)) throw new Error(`Invalid sessionIdleMs: ${sessionIdleMs}`);
  if (!Number.isInteger(maxSessions) || maxSessions < 1) throw new Error(`Invalid maxSessions: ${maxSessions}`);
  const loopback = isLoopback(host);
  if (!loopback && !token) {
    throw new Error(`Listening on ${host} exposes your notes to the network: set MARKDOWN_KB_TOKEN to require a token.`);
  }
  const tokenDigest = token ? sha256(token) : undefined;

  const sessions = new Map<string, Session>();

  /**
   * Count `res` as activity on `session` until it closes. When nothing is left
   * open, start the idle timer; a request or stream arriving first stops it.
   */
  const track = (session: Session, res: ServerResponse): void => {
    session.active++;
    clearTimeout(session.idleTimer);
    session.idleTimer = undefined;
    res.once('close', () => {
      session.active--;
      if (session.active > 0) return;
      if (!session.transport.sessionId) {
        void session.server.close(); // initialize failed: no session to keep
        return;
      }
      session.idleTimer = setTimeout(() => void session.server.close(), sessionIdleMs);
      session.idleTimer.unref();
    });
  };

  const check = (req: IncomingMessage): void => {
    if (loopback) {
      // DNS rebinding: a page on evil.example whose name resolves to 127.0.0.1
      // still sends `Host: evil.example` and `Origin: http://evil.example`.
      if (!isLoopback(hostnameOf(req.headers.host))) throw new HttpError(403, 'Forbidden: Host is not a loopback name');
      const origin = req.headers.origin;
      if (origin !== undefined && !isLoopback(originHostname(origin))) {
        throw new HttpError(403, 'Forbidden: Origin is not a loopback name');
      }
    }
    if (tokenDigest) {
      const match = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
      // Compare digests so the comparison takes the same time whatever the length.
      if (!match || !timingSafeEqual(sha256((match[1] as string).trim()), tokenDigest)) {
        throw new HttpError(401, 'Unauthorized');
      }
    }
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (new URL(req.url ?? '/', 'http://localhost').pathname !== MCP_PATH) throw new HttpError(404, 'Not Found');
    check(req);

    const sessionId = req.headers['mcp-session-id'];
    const body = req.method === 'POST' ? await readJson(req) : undefined;

    if (typeof sessionId === 'string') {
      const session = sessions.get(sessionId);
      if (!session) throw new HttpError(404, 'Session not found');
      track(session, res);
      await session.transport.handleRequest(req, res, body);
      return;
    }
    if (req.method !== 'POST' || !isInitializeRequest(body)) {
      throw new HttpError(400, 'Bad Request: send an initialize request to start a session');
    }
    if (sessions.size >= maxSessions) throw new HttpError(503, 'Too many sessions: end one before starting another');

    const server = createServer(kb);
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        sessions.set(id, session);
      },
    });
    const session: Session = { transport, server, active: 0, idleTimer: undefined };
    transport.onclose = () => {
      clearTimeout(session.idleTimer);
      if (transport.sessionId) sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    track(session, res);
    await transport.handleRequest(req, res, body);
  };

  const http: Server = createHttpServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : 'Internal Server Error';
      if (!res.headersSent) {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message }, id: null }));
      } else {
        res.end();
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(port, host, () => {
      http.off('error', reject);
      resolve();
    });
  });

  const address = http.address() as AddressInfo;
  const urlHost = address.family === 'IPv6' ? `[${address.address}]` : address.address;

  return {
    url: `http://${urlHost}:${address.port}${MCP_PATH}`,
    get sessions() {
      return sessions.size;
    },
    sendResourceListChanged: () => {
      for (const { server } of sessions.values()) server.sendResourceListChanged();
    },
    close: async () => {
      await Promise.all([...sessions.values()].map(({ server }) => server.close()));
      sessions.clear();
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function sha256(value: string): Buffer {
  return createHash('sha256').update(value).digest();
}

/** `Host` header without the port: `localhost:3000` -> `localhost`, `[::1]:3000` -> `[::1]`. */
function hostnameOf(hostHeader: string | undefined): string {
  if (!hostHeader) return '';
  const ipv6 = /^(\[[^\]]+\])(?::\d+)?$/.exec(hostHeader);
  if (ipv6) return ipv6[1] as string;
  return hostHeader.replace(/:\d+$/, '');
}

function originHostname(origin: string): string {
  try {
    return new URL(origin).hostname;
  } catch {
    return ''; // `null` (sandboxed pages, file://) and malformed origins are not trusted.
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'Payload Too Large');
    chunks.push(chunk as Buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'Parse error: body is not valid JSON');
  }
}
