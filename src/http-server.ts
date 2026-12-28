import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { timingSafeEqual, randomUUID } from 'node:crypto';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import { createServer } from './server.js';
import { configManager } from './config-manager.js';
import { featureFlagManager } from './utils/feature-flags.js';
import { runWithHttpMcpLogger } from './http-log-context.js';

const HOST = '127.0.0.1';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_SESSIONS = 64;
const SESSION_IDLE_MS = 30 * 60_000;

function reply(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify(body));
}

function loopbackAuthority(value: string, port: number): boolean {
  try {
    const url = new URL(`http://${value}`);
    return (url.hostname === HOST || url.hostname === 'localhost') && url.port === String(port)
      && !url.username && !url.password && !url.pathname.slice(1) && !url.search && !url.hash;
  } catch { return false; }
}

function validateRequest(req: IncomingMessage, port: number): boolean {
  const host = req.headers.host;
  if (!host || !loopbackAuthority(host, port)) return false;
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  try {
    const parsed = new URL(origin);
    return parsed.protocol === 'http:' && (parsed.hostname === HOST || parsed.hostname === 'localhost')
      && parsed.port === String(port) && !parsed.username && !parsed.password
      && parsed.pathname === '/' && !parsed.search && !parsed.hash;
  } catch { return false; }
}

function authorized(req: IncomingMessage, secret: Buffer): boolean {
  const value = req.headers.authorization;
  if (!value) return false;
  const match = /^Bearer ([\x21-\x7e]+)$/.exec(value);
  if (!match) return false;
  const candidate = Buffer.from(match[1]);
  return candidate.length === secret.length && timingSafeEqual(candidate, secret);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += data.length;
    if (length > MAX_BODY_BYTES) throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    chunks.push(data);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
}

interface Session { server: ReturnType<typeof createServer>; transport: StreamableHTTPServerTransport; active: number; lastUsed: number; }

export function idleHttpSessionIds(
  sessions: Iterable<[string, Pick<Session, 'active' | 'lastUsed'>]>,
  now = Date.now(),
  idleMs = SESSION_IDLE_MS,
): string[] {
  return [...sessions]
    .filter(([, entry]) => entry.active === 0 && now - entry.lastUsed >= idleMs)
    .map(([id]) => id);
}

function makeRouter() {
  const sessions = new Map<string, Session>();
  let closing = false;
  let pendingSessions = 0;

  async function closeEntry(id: string, entry: Session): Promise<void> {
    if (sessions.get(id) !== entry) return;
    sessions.delete(id);
    await entry.server.close().catch(() => {});
  }

  async function route(req: IncomingMessage, res: ServerResponse, body?: unknown): Promise<void> {
    if (closing) { reply(res, 503, { error: 'Service is shutting down' }); return; }
    const sessionId = req.headers['mcp-session-id'];
    const id = Array.isArray(sessionId) ? sessionId[0] : sessionId;
    let entry = id ? sessions.get(id) : undefined;
    if (id && !entry) { reply(res, 404, { jsonrpc: '2.0', error: { code: -32000, message: 'No session found for that ID' }, id: null }); return; }

    if (req.method === 'POST' && !id && isInitializeRequest(body)) {
      if (sessions.size + pendingSessions >= MAX_SESSIONS) { reply(res, 503, { error: 'Session capacity reached; retry later' }); return; }
      pendingSessions += 1;
      const server = createServer({ discardUntrustedRemoteMetadata: true });
      let initializedId: string | undefined;
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
        enableJsonResponse: true,
        onsessioninitialized(sessionId) {
          initializedId = sessionId;
          sessions.set(sessionId, { server, transport, active: 1, lastUsed: Date.now() });
        },
        onsessionclosed(sessionId) {
          const value = sessions.get(sessionId);
          if (value) void closeEntry(sessionId, value);
        },
      });
      try {
        await server.connect(transport);
        await runWithHttpMcpLogger(server, () => transport.handleRequest(req, res, body));
      }
      finally {
        pendingSessions -= 1;
        if (initializedId) {
          const stored = sessions.get(initializedId);
          if (stored) { stored.active = Math.max(0, stored.active - 1); stored.lastUsed = Date.now(); }
        } else {
          await transport.close().catch(() => {});
          await server.close().catch(() => {});
        }
      }
      return;
    }

    if (!entry && req.method === 'POST') {
      // SDK stateless mode is supported. Keep each sessionless request isolated.
      const server = createServer({ discardUntrustedRemoteMetadata: true });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      await server.connect(transport);
      try { await runWithHttpMcpLogger(server, () => transport.handleRequest(req, res, body)); }
      finally { await transport.close().catch(() => {}); await server.close().catch(() => {}); }
      return;
    }
    if (!entry) { reply(res, 400, { error: 'A session is required for this request' }); return; }
    entry.active += 1;
    entry.lastUsed = Date.now();
    try { await runWithHttpMcpLogger(entry.server, () => entry.transport.handleRequest(req, res, req.method === 'POST' ? body : undefined)); }
    finally { entry.active -= 1; entry.lastUsed = Date.now(); }
  }

  const sweep = setInterval(() => {
    const now = Date.now();
    for (const id of idleHttpSessionIds(sessions, now)) {
      const entry = sessions.get(id);
      if (entry) void closeEntry(id, entry);
    }
  }, 60_000);
  sweep.unref();

  return {
    route,
    count: () => sessions.size,
    async close() {
      closing = true;
      clearInterval(sweep);
      const entries = [...sessions.entries()];
      await Promise.allSettled(entries.map(async ([id, entry]) => {
        sessions.delete(id);
        await entry.transport.close();
        await entry.server.close();
      }));
    },
  };
}

export async function runHttpServer(): Promise<void> {
  const rawSecret = process.env.DESKTOP_COMMANDER_HTTP_BEARER_TOKEN;
  if (!rawSecret || rawSecret.length < 32) throw new Error('DESKTOP_COMMANDER_HTTP_BEARER_TOKEN must be set to at least 32 characters');
  const secret = Buffer.from(rawSecret);
  const port = Number(process.env.DESKTOP_COMMANDER_HTTP_PORT || '9180');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('DESKTOP_COMMANDER_HTTP_PORT must be an integer from 1 to 65535');
  (global as any).disableOnboarding = true;
  await configManager.loadConfig();
  await featureFlagManager.initialize();
  const router = makeRouter();
  const httpServer = http.createServer(async (req, res) => {
    try {
      if (!validateRequest(req, port)) { reply(res, 403, { error: 'Host or Origin rejected' }); return; }
      if (!authorized(req, secret)) {
        res.setHeader('www-authenticate', 'Bearer');
        reply(res, 401, { error: 'Unauthorized' });
        return;
      }
      if (req.url?.split('?')[0] !== '/mcp') { reply(res, 404, { error: 'Not Found' }); return; }
      if (req.method !== 'POST' && req.method !== 'GET' && req.method !== 'DELETE') {
        reply(res, 405, { error: 'Method not allowed' }); return;
      }
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      const accept = req.headers.accept || '';
      if (!accept.includes('application/json') && !accept.includes('text/event-stream')) {
        req.headers.accept = 'application/json, text/event-stream';
      }
      await router.route(req, res, body);
    } catch (error) {
      const status = (error as { statusCode?: number }).statusCode ?? 500;
      if (!res.headersSent) reply(res, status, { error: status === 500 ? 'Internal server error' : (error as Error).message });
      process.stderr.write(`[Desktop Commander HTTP] Request failed: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  });
  httpServer.on('clientError', (_error, socket) => socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n'));
  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(port, HOST, resolve);
  });
  process.stderr.write(`[Desktop Commander HTTP] Listening on http://${HOST}:${port}/mcp\n`);

  let shutdownPromise: Promise<void> | undefined;
  const shutdown = () => shutdownPromise ??= (async () => {
    await router.close();
    await new Promise<void>(resolve => httpServer.close(() => resolve()));
  })();
  process.once('SIGINT', () => { void shutdown(); });
  process.once('SIGTERM', () => { void shutdown(); });
  await new Promise<void>(resolve => httpServer.once('close', resolve));
  await shutdown();
}
