import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createMcpHandler,
  isJsonContentType,
  localhostAllowedHostnames,
  localhostAllowedOrigins,
  validateHostHeader,
  validateOriginHeader,
} from '@modelcontextprotocol/server';
import type { AppConfig } from './config.js';
import type { AuthContext, BearerVerifier } from './auth/context.js';
import { ALL_PERMISSIONS } from './auth/permissions.js';
import { AppError, httpStatusForError, mapDbError } from './errors.js';
import type { Logger } from './observability/logger.js';
import type { MetricsRegistry } from './observability/metrics.js';
import type { OpsService } from './services/opsService.js';
import { createOpsMcpServer, TOOL_CATALOG } from './mcp/server.js';
import { redactText } from './security/redaction.js';

export interface WebAppDeps {
  config: AppConfig;
  service: OpsService;
  verifier: BearerVerifier;
  logger: Logger;
  metrics: MetricsRegistry;
  readPoolPing: () => Promise<boolean>;
}

function resolveAssetPath(relParts: string[]): string | null {
  const fromCwd = join(process.cwd(), ...relParts);
  if (existsSync(fromCwd)) return fromCwd;
  const fromModule = fileURLToPath(new URL(`../${relParts.join('/')}`, import.meta.url));
  if (existsSync(fromModule)) return fromModule;
  return null;
}

function jsonResponse(
  status: number,
  body: unknown,
  extraHeaders?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(extraHeaders ?? {}),
    },
  });
}

/**
 * Web-Standard Fetch router shared by Vercel Serverless Functions (api/index.ts)
 * and testable directly via standard Request / Response without binding a port.
 *
 * Supports both `/mcp` and `/api/mcp` for Streamable HTTP (MCP 2026-07-28 spec +
 * stateless 2025 fallback), RFC 9728 metadata, health/readiness/metrics, and the
 * optional operator Integration Console (`/console`).
 */
export function createWebApp(deps: WebAppDeps): {
  fetch: (request: Request) => Promise<Response>;
  close: () => Promise<void>;
} {
  const { config, service, verifier, logger, metrics, readPoolPing } = deps;
  const authStorage = new AsyncLocalStorage<AuthContext>();

  const vercelHosts = [
    process.env.VERCEL_URL,
    process.env.VERCEL_BRANCH_URL,
    process.env.VERCEL_PROJECT_PRODUCTION_URL,
  ]
    .map((v) => v?.trim())
    .filter((v): v is string => Boolean(v));

  const allowedHosts =
    config.http.allowedHosts.length > 0
      ? config.http.allowedHosts
      : [...localhostAllowedHostnames(), ...vercelHosts];

  const allowedOrigins =
    config.http.allowedOrigins.length > 0
      ? config.http.allowedOrigins
      : [
          ...localhostAllowedOrigins(),
          ...vercelHosts.map((h) => `https://${h}`),
        ];

  const defaultVercelOrigin = vercelHosts[0] ? `https://${vercelHosts[0]}` : null;
  const configuredResourceUrl =
    config.http.resourceUrl ??
    (defaultVercelOrigin ? `${defaultVercelOrigin}/mcp` : `http://${config.http.host}:${config.http.port}/mcp`);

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

  const withCors = (res: Response, originHeader: string | null): Response => {
    if (!originHeader) return res;
    const headers = new Headers(res.headers);
    headers.set('Access-Control-Allow-Origin', originHeader);
    headers.set('Vary', 'Origin');
    headers.set('Access-Control-Allow-Headers', 'Authorization, Content-Type, MCP-Protocol-Version');
    headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };

  const authenticate = async (
    request: Request,
    resourceMetadataUrl: string,
  ): Promise<{ auth: AuthContext } | { response: Response }> => {
    const authHeader = request.headers.get('authorization');
    const requestId = randomUUID();
    const traceHeader = request.headers.get('x-trace-id')?.slice(0, 128) ?? undefined;

    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      metrics.recordAuthDenial();
      return {
        response: jsonResponse(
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
            'WWW-Authenticate': `Bearer realm="mcp", resource_metadata="${resourceMetadataUrl}"`,
          },
        ),
      };
    }

    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) {
      metrics.recordAuthDenial();
      return {
        response: jsonResponse(401, {
          error: { code: 'FORBIDDEN', message: 'Empty Bearer token.', retryable: false, request_id: requestId },
        }),
      };
    }

    try {
      const auth = await verifier.verifyToken(token, requestId, traceHeader);
      return { auth };
    } catch (err) {
      metrics.recordAuthDenial();
      const appErr = err instanceof AppError ? err : new AppError('FORBIDDEN', 'Authentication failed.');
      return {
        response: jsonResponse(
          401,
          { error: appErr.toSafePayload(requestId) },
          {
            'WWW-Authenticate': `Bearer error="invalid_token", resource_metadata="${resourceMetadataUrl}"`,
          },
        ),
      };
    }
  };

  const readJsonBody = async (request: Request, maxBytes = 65_536): Promise<unknown> => {
    const raw = await request.text();
    if (Buffer.byteLength(raw, 'utf8') > maxBytes) {
      throw new AppError('INVALID_ARGUMENT', 'Request body exceeds maximum allowed size.');
    }
    if (!raw.trim()) return {};
    try {
      return JSON.parse(raw);
    } catch {
      throw new AppError('INVALID_ARGUMENT', 'Request body must be valid JSON.');
    }
  };

  return {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const hostHeader = request.headers.get('host');
      const originHeader = request.headers.get('origin');
      const resourceMetadataUrl = new URL('/.well-known/oauth-protected-resource', configuredResourceUrl).toString();

      // Host header DNS-rebinding & Origin CSRF checks (bypass only liveness/readiness probes)
      if (url.pathname !== '/healthz' && url.pathname !== '/readyz') {
        const hostResult = validateHostHeader(hostHeader, allowedHosts);
        if (!hostResult.ok) {
          return jsonResponse(403, { error: { code: 'FORBIDDEN', message: 'Host header is not permitted.' } });
        }
        if (originHeader) {
          const originResult = validateOriginHeader(originHeader, allowedOrigins);
          if (!originResult.ok) {
            return jsonResponse(403, { error: { code: 'FORBIDDEN', message: 'Origin header is not permitted.' } });
          }
          if (request.method === 'OPTIONS') {
            return withCors(new Response(null, { status: 204 }), originHeader);
          }
        }
      }

      const respond = (r: Response) => withCors(r, originHeader);

      if (url.pathname === '/healthz' && request.method === 'GET') {
        return respond(jsonResponse(200, { status: 'ok', version: config.serverVersion }));
      }
      if (url.pathname === '/readyz' && request.method === 'GET') {
        try {
          const dbOk = await readPoolPing();
          return respond(
            jsonResponse(dbOk ? 200 : 503, {
              status: dbOk ? 'ready' : 'unavailable',
              read_db: dbOk,
              writes_enabled: config.writesEnabled,
            }),
          );
        } catch (err) {
          const mapped = mapDbError(err);
          return respond(
            jsonResponse(503, {
              status: 'unavailable',
              read_db: false,
              writes_enabled: config.writesEnabled,
              reason: mapped.code,
              detail: mapped.message,
            }),
          );
        }
      }
      if (url.pathname === '/metrics' && request.method === 'GET') {
        return respond(
          new Response(metrics.renderPrometheus(), {
            status: 200,
            headers: {
              'Content-Type': 'text/plain; version=0.0.4; charset=utf-8',
              'Cache-Control': 'no-store',
            },
          }),
        );
      }

      if (url.pathname === '/.well-known/oauth-protected-resource' && request.method === 'GET') {
        return respond(
          jsonResponse(200, {
            resource: configuredResourceUrl,
            authorization_servers: config.http.oauthIssuer ? [config.http.oauthIssuer] : [],
            scopes_supported: [...ALL_PERMISSIONS],
            bearer_methods_supported: ['header'],
          }),
        );
      }

      if ((url.pathname === '/' || url.pathname === '/console') && request.method === 'GET') {
        const consoleHtmlPath = resolveAssetPath(['public', 'console.html']);
        if (!consoleHtmlPath) {
          return respond(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'Console UI asset is not installed.' } }));
        }
        const html = readFileSync(consoleHtmlPath, 'utf8');
        return respond(
          new Response(html, {
            status: 200,
            headers: {
              'Content-Type': 'text/html; charset=utf-8',
              'Cache-Control': 'no-store',
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy':
                "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
            },
          }),
        );
      }

      if (url.pathname.startsWith('/api/console/')) {
        const authRes = await authenticate(request, resourceMetadataUrl);
        if ('response' in authRes) return respond(authRes.response);
        const { auth } = authRes;

        try {
          if (url.pathname === '/api/console/overview' && request.method === 'GET') {
            const status = service.getStatus();
            return respond(
              jsonResponse(200, {
                server_name: status.serverName,
                server_version: status.serverVersion,
                transport: process.env.VERCEL ? 'vercel-streamable-http' : 'streamable-http',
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
              }),
            );
          }
          if (url.pathname === '/api/console/schema' && request.method === 'GET') {
            const factsPath = resolveAssetPath(['docs', 'schema-facts.json']);
            if (!factsPath) {
              return respond(
                jsonResponse(200, {
                  exists: false,
                  message: 'No schema discovery snapshot yet. Run discovery using the configured read-only database connection.',
                }),
              );
            }
            const raw = JSON.parse(readFileSync(factsPath, 'utf8')) as Record<string, unknown>;
            return respond(jsonResponse(200, { exists: true, facts: raw }));
          }
          if (url.pathname === '/api/console/tools' && request.method === 'GET') {
            return respond(jsonResponse(200, { writes_enabled: config.writesEnabled, tools: TOOL_CATALOG }));
          }
          if (url.pathname === '/api/console/history' && request.method === 'GET') {
            return respond(jsonResponse(200, { items: service.getStatus().recentHistory }));
          }
          if (url.pathname === '/api/console/audit' && request.method === 'GET') {
            const page = await service.listAuditEvents(auth, {
              target_id: url.searchParams.get('target_id') ?? undefined,
              page_size: 50,
            });
            return respond(jsonResponse(200, page));
          }
          if (url.pathname === '/api/console/tickets' && request.method === 'GET') {
            const page = await service.listTickets(auth, { page_size: 25 });
            return respond(jsonResponse(200, page));
          }
          if (url.pathname === '/api/console/tickets/preview' && request.method === 'POST') {
            const body = (await readJsonBody(request)) as { ticket_id?: string; new_status?: string };
            if (!body.ticket_id || !body.new_status) {
              throw new AppError('INVALID_ARGUMENT', 'ticket_id and new_status are required.');
            }
            const preview = await service.previewTicketStatusUpdate(auth, {
              ticket_id: String(body.ticket_id),
              new_status: body.new_status as 'open' | 'pending' | 'waiting_customer' | 'resolved' | 'closed',
            });
            return respond(jsonResponse(200, preview));
          }
          if (url.pathname === '/api/console/tickets/status' && request.method === 'POST') {
            const body = (await readJsonBody(request)) as Record<string, string | undefined>;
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
            return respond(jsonResponse(200, updated));
          }
          return respond(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'Console endpoint not found.' } }));
        } catch (err) {
          const appErr = err instanceof AppError ? err : new AppError('INTERNAL_ERROR', 'Request failed.');
          return respond(jsonResponse(httpStatusForError(appErr.code), { error: appErr.toSafePayload(auth.requestId) }));
        }
      }

      // Streamable HTTP MCP Endpoint (both /mcp and /api/mcp)
      if (url.pathname === '/mcp' || url.pathname === '/api/mcp') {
        if (request.method === 'POST' && !isJsonContentType(request.headers.get('content-type'))) {
          return respond(
            jsonResponse(415, { error: { code: 'INVALID_ARGUMENT', message: 'Content-Type must be application/json.' } }),
          );
        }
        const authRes = await authenticate(request, resourceMetadataUrl);
        if ('response' in authRes) return respond(authRes.response);
        const { auth } = authRes;

        try {
          const mcpRes = await authStorage.run(auth, async () => {
            return await mcpHandler.fetch(request, {
              authInfo: {
                token: '[VERIFIED_BY_RESOURCE_SERVER]',
                clientId: auth.principalId,
                scopes: [...auth.permissions],
                extra: { tenantScopes: [...auth.tenantScopes], requestId: auth.requestId },
              },
            });
          });
          return respond(mcpRes);
        } catch (err) {
          logger.error('mcp.web.handler_error', {
            message: redactText(err instanceof Error ? err.message : String(err)),
          });
          return respond(
            jsonResponse(500, {
              error: {
                code: 'INTERNAL_ERROR',
                message: 'MCP request failed.',
                retryable: false,
                request_id: auth.requestId,
              },
            }),
          );
        }
      }

      return respond(jsonResponse(404, { error: { code: 'NOT_FOUND', message: 'Route not found.' } }));
    },
    async close() {
      await mcpHandler.close().catch(() => {});
    },
  };
}
