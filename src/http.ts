import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import {
  createMcpHandler,
  isJsonContentType,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  validateHostHeader,
  validateOriginHeader,
} from '@modelcontextprotocol/server';
import { toNodeHandler } from '@modelcontextprotocol/node';
import { loadConfig, type AppConfig } from './config.js';
import { createBearerVerifier, type AuthContext, type BearerVerifier } from './auth/context.js';
import { ALL_PERMISSIONS } from './auth/permissions.js';
import { createReadPool, createWritePool } from './db/pool.js';
import { withReadTransaction } from './db/read.js';
import { AppError, httpStatusForError, mapDbError } from './errors.js';
import { createLogger, type Logger } from './observability/logger.js';
import { defaultMetrics, type MetricsRegistry } from './observability/metrics.js';
import { OpsService } from './services/opsService.js';
import { createOpsMcpServer, TOOL_CATALOG } from './mcp/server.js';
import { redactText } from './security/redaction.js';

export interface HttpAppHandle {
  server: ReturnType<typeof createServer>;
  close(): Promise<void>;
}

/**
 * Starts the remote Streamable HTTP MCP server (SDK v2 / 2026-07-28 spec).
 * Enforces:
 * - OAuth 2.0 Protected Resource Metadata (RFC 9728) at /.well-known/oauth-protected-resource
 * - Bearer JWT verification (iss, aud/resource, exp, signature) — NO token passthrough
 * - Host & Origin header validation (DNS rebinding & CSRF protection)
 * - Content-Type: application/json gate on POST /mcp
 * - Per-request AsyncLocalStorage<AuthContext> isolation across concurrent requests
 * - /healthz, /readyz, /metrics outside the MCP endpoint
 * - Optional /console UI & /api/console/* routes backed by the SAME secured OpsService
 */
export function createHttpServer(deps: {
  config: AppConfig;
  service: OpsService;
  verifier: BearerVerifier;
  logger: Logger;
  metrics: MetricsRegistry;
  readPoolPing: () => Promise<boolean>;
}): HttpAppHandle {
  const { config, service, verifier, logger, metrics, readPoolPing } = deps;
  const authStorage = new AsyncLocalStorage<AuthContext>();

  const allowedHosts =
    config.http.allowedHosts.length > 0 ? config.http.allowedHosts : localhostAllowedHostnames();
  const allowedOrigins =
    config.http.allowedOrigins.length > 0 ? config.http.allowedOrigins : localhostAllowedOrigins();

  const resourceUrl =
    config.http.resourceUrl ?? `http://${config.http.host}:${config.http.port}/mcp`;

  const mcpHandler = createMcpHandler(
    () =>
      createOpsMcpServer({
        serverName: config.serverName,
        serverVersion: config.serverVersion,
        service,
        resolveAuth: () => {
          const ctx = authStorage.getStore();
          if (!ctx) {
            throw new AppError('FORBIDDEN', 'Missing verified request AuthContext.');
          }
          return ctx;
        },
        writesEnabled: config.writesEnabled,
      }),
    { legacy: 'stateless' },
  );

  const nodeMcpHandler = toNodeHandler(mcpHandler, {
    maxRequestBodySize: 1_048_576, // 1 MiB cap
    onerror: (err) => {
      logger.error('mcp.http.handler_error', { message: redactText(err.message) });
    },
  });

  const sendJson = (res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>) => {
    const raw = JSON.stringify(body);
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders ?? {}),
    });
    res.end(raw);
  };

  const authenticate = async (req: IncomingMessage, res: ServerResponse): Promise<AuthContext | null> => {
    const authHeader = req.headers.authorization;
    const requestId = randomUUID();
    const traceHeader = typeof req.headers['x-trace-id'] === 'string' ? req.headers['x-trace-id'].slice(0, 128) : undefined;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      metrics.recordAuthDenial();
      sendJson(
        res,
        401,
        {
          error: {
            code: 'FORBIDDEN',
            message: 'Missing or malformed Bearer authorization header.',
            retryable: false,
            request_id: requestId,
          },
        },
        {
          'WWW-Authenticate': `Bearer realm="mcp", resource_metadata="${new URL('/.well-known/oauth-protected-resource', resourceUrl).toString()}"`,
        },
      );
      return null;
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      metrics.recordAuthDenial();
      sendJson(res, 401, {
        error: { code: 'FORBIDDEN', message: 'Empty Bearer token.', retryable: false, request_id: requestId },
      });
      return null;
    }

    try {
      return await verifier.verifyToken(token, requestId, traceHeader);
    } catch (err) {
      metrics.recordAuthDenial();
      const appErr = err instanceof AppError ? err : new AppError('FORBIDDEN', 'Authentication failed.');
      sendJson(res, 401, { error: appErr.toSafePayload(requestId) }, {
        'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${new URL('/.well-known/oauth-protected-resource', resourceUrl).toString()}"`,
      });
      return null;
    }
  };

  const readJsonBody = async (req: IncomingMessage, maxBytes = 65_536): Promise<unknown> => {
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        throw new AppError('INVALID_ARGUMENT', 'Request body exceeds maximum allowed size.');
      }
      chunks.push(buf);
    }
    if (total === 0) return {};
    try {
      return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
      throw new AppError('INVALID_ARGUMENT', 'Request body must be valid JSON.');
    }
  };

  const consoleHtmlPath = join(process.cwd(), 'public', 'console.html');

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? `${config.http.host}:${config.http.port}`}`);

    // Host header DNS-rebinding check on all routes except Kubernetes health probes
    if (url.pathname !== '/healthz' && url.pathname !== '/readyz') {
      const hostResult = validateHostHeader(req.headers.host, allowedHosts);
      if (!hostResult.ok) {
        sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Host header is not permitted.' } });
        return;
      }
      if (req.headers.origin) {
        const originResult = validateOriginHeader(req.headers.origin, allowedOrigins);
        if (!originResult.ok) {
          sendJson(res, 403, { error: { code: 'FORBIDDEN', message: 'Origin header is not permitted.' } });
          return;
        }
        res.setHeader('Access-Control-Allow-Origin', req.headers.origin);
        res.setHeader('Vary', 'Origin');
        res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      }
      if (req.method === 'OPTIONS') {
        res.writeHead(204);
        res.end();
        return;
      }
    }

    // Health, readiness, metrics (no secrets exposed)
    if (url.pathname === '/healthz' && req.method === 'GET') {
      sendJson(res, 200, { status: 'ok', version: config.serverVersion });
      return;
    }
    if (url.pathname === '/readyz' && req.method === 'GET') {
      try {
        const dbOk = await readPoolPing();
        sendJson(res, dbOk ? 200 : 503, {
          status: dbOk ? 'ready' : 'unavailable',
          read_db: dbOk,
          writes_enabled: config.writesEnabled,
        });
      } catch (err) {
        const mapped = mapDbError(err);
        sendJson(res, 503, {
          status: 'unavailable',
          read_db: false,
          writes_enabled: config.writesEnabled,
          reason: mapped.code,
          detail: mapped.message,
        });
      }
      return;
    }
    if (url.pathname === '/metrics' && req.method === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(metrics.renderPrometheus());
      return;
    }

    // RFC 9728 OAuth Protected Resource Metadata
    if (url.pathname === '/.well-known/oauth-protected-resource' && req.method === 'GET') {
      sendJson(res, 200, {
        resource: resourceUrl,
        authorization_servers: config.http.oauthIssuer ? [config.http.oauthIssuer] : [],
        scopes_supported: [...ALL_PERMISSIONS],
        bearer_methods_supported: ['header'],
      });
      return;
    }

    // Optional restrained human-facing Integration Console (static shell — zero embedded credentials)
    if ((url.pathname === '/' || url.pathname === '/console') && req.method === 'GET') {
      if (!existsSync(consoleHtmlPath)) {
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Console UI asset is not installed.' } });
        return;
      }
      const html = readFileSync(consoleHtmlPath, 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
      });
      res.end(html);
      return;
    }

    // Secured Console API (routes through the EXACT SAME AuthContext + OpsService!)
    if (url.pathname.startsWith('/api/console/')) {
      const auth = await authenticate(req, res);
      if (!auth) return;

      try {
        if (url.pathname === '/api/console/overview' && req.method === 'GET') {
          const status = service.getStatus();
          sendJson(res, 200, {
            server_name: status.serverName,
            server_version: status.serverVersion,
            transport: 'streamable-http',
            writes_enabled: status.writesEnabled,
            read_target: status.readTargetRedacted,
            write_target: status.writeTargetRedacted,
            statement_timeout_ms: status.statementTimeoutMs,
            principal: {
              principal_id: auth.principalId,
              actor_type: auth.actorType,
              auth_method: auth.authMethod,
              tenant_scopes: auth.tenantScopes,
              permissions: auth.permissions,
            },
            metrics: status.metrics,
          });
          return;
        }
        if (url.pathname === '/api/console/schema' && req.method === 'GET') {
          const factsPath = join(process.cwd(), 'docs', 'schema-facts.json');
          if (!existsSync(factsPath)) {
            sendJson(res, 200, { exists: false, message: 'No schema discovery snapshot yet. Run discovery using the configured read-only database connection.' });
            return;
          }
          const raw = JSON.parse(readFileSync(factsPath, 'utf8')) as Record<string, unknown>;
          sendJson(res, 200, { exists: true, facts: raw });
          return;
        }
        if (url.pathname === '/api/console/tools' && req.method === 'GET') {
          sendJson(res, 200, { writes_enabled: config.writesEnabled, tools: TOOL_CATALOG });
          return;
        }
        if (url.pathname === '/api/console/history' && req.method === 'GET') {
          sendJson(res, 200, { items: service.getStatus().recentHistory });
          return;
        }
        if (url.pathname === '/api/console/audit' && req.method === 'GET') {
          const page = await service.listAuditEvents(auth, {
            target_id: url.searchParams.get('target_id') ?? undefined,
            page_size: 50,
          });
          sendJson(res, 200, page);
          return;
        }
        if (url.pathname === '/api/console/tickets' && req.method === 'GET') {
          const page = await service.listTickets(auth, { page_size: 25 });
          sendJson(res, 200, page);
          return;
        }
        if (url.pathname === '/api/console/tickets/preview' && req.method === 'POST') {
          const body = (await readJsonBody(req)) as { ticket_id?: string; new_status?: string };
          if (!body.ticket_id || !body.new_status) {
            throw new AppError('INVALID_ARGUMENT', 'ticket_id and new_status are required.');
          }
          const preview = await service.previewTicketStatusUpdate(auth, {
            ticket_id: String(body.ticket_id),
            new_status: body.new_status as 'open' | 'pending' | 'waiting_customer' | 'resolved' | 'closed',
          });
          sendJson(res, 200, preview);
          return;
        }
        if (url.pathname === '/api/console/tickets/status' && req.method === 'POST') {
          const body = (await readJsonBody(req)) as Record<string, string | undefined>;
          if (!body.ticket_id || !body.new_status || !body.expected_updated_at_token || !body.idempotency_key) {
            throw new AppError(
              'INVALID_ARGUMENT',
              'ticket_id, new_status, expected_updated_at_token, and idempotency_key are required.',
            );
          }
          const updated = await service.updateTicketStatus(auth, {
            ticket_id: body.ticket_id,
            new_status: body.new_status as 'open' | 'pending' | 'waiting_customer' | 'resolved' | 'closed',
            expected_updated_at_token: body.expected_updated_at_token,
            idempotency_key: body.idempotency_key,
            reason: body.reason,
            confirmation_token: body.confirmation_token,
          });
          sendJson(res, 200, updated);
          return;
        }
        sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Console endpoint not found.' } });
      } catch (err) {
        const appErr = err instanceof AppError ? err : new AppError('INTERNAL_ERROR', 'Request failed.');
        sendJson(res, httpStatusForError(appErr.code), { error: appErr.toSafePayload(auth.requestId) });
      }
      return;
    }

    // Streamable HTTP MCP Endpoint
    if (url.pathname === '/mcp') {
      if (req.method === 'POST' && !isJsonContentType(req.headers['content-type'] ?? null)) {
        sendJson(res, 415, { error: { code: 'INVALID_ARGUMENT', message: 'Content-Type must be application/json.' } });
        return;
      }
      const auth = await authenticate(req, res);
      if (!auth) return;

      // Attach verified AuthInfo metadata (NEVER pass raw token downstream to DB/tools!)
      (req as IncomingMessage & { auth?: unknown }).auth = {
        token: '[VERIFIED_BY_RESOURCE_SERVER]',
        clientId: auth.principalId,
        scopes: [...auth.permissions],
        extra: { tenantScopes: [...auth.tenantScopes], requestId: auth.requestId },
      };

      await authStorage.run(auth, async () => {
        if (!req.method || !req.url) {
          sendJson(res, 400, { error: { code: 'INVALID_ARGUMENT', message: 'Malformed HTTP request.' } });
          return;
        }
        await nodeMcpHandler(req as IncomingMessage & { method: string; url: string }, res);
      });
      return;
    }

    sendJson(res, 404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } });
  });

  return {
    server,
    async close() {
      await mcpHandler.close().catch(() => {});
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  const verifier = createBearerVerifier(config.http);
  const readPool = createReadPool(config, defaultMetrics);
  const writePool = createWritePool(config, defaultMetrics);

  const service = new OpsService({
    config,
    readPool,
    writePool,
    logger,
    metrics: defaultMetrics,
  });

  const handle = createHttpServer({
    config,
    service,
    verifier,
    logger,
    metrics: defaultMetrics,
    readPoolPing: async () => {
      await withReadTransaction(readPool, defaultMetrics, async (c) => {
        await c.query('SELECT 1');
      });
      return true;
    },
  });

  await new Promise<void>((resolve) => {
    handle.server.listen(config.http.port, config.http.host, () => resolve());
  });

  logger.info('mcp.server.started', {
    transport: 'streamable-http',
    host: config.http.host,
    port: config.http.port,
    writes_enabled: config.writesEnabled,
    read_target: readPool.redactedTarget,
    write_target: writePool ? writePool.redactedTarget : null,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('mcp.server.stopping', { signal });
    await handle.close();
    await Promise.allSettled([readPool.end(), writePool ? writePool.end() : Promise.resolve()]);
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

// Run only when executed directly as entrypoint
if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    process.stderr.write(
      JSON.stringify({
        timestamp: new Date().toISOString(),
        level: 'error',
        event: 'mcp.http.fatal',
        message: redactText(err instanceof Error ? err.message : String(err)),
      }) + '\n',
    );
    process.exit(1);
  });
}
