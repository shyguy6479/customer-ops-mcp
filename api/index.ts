import { loadConfig } from '../src/config.js';
import { createBearerVerifier } from '../src/auth/context.js';
import { createReadPool, createWritePool } from '../src/db/pool.js';
import { withReadTransaction } from '../src/db/read.js';
import { createLogger } from '../src/observability/logger.js';
import { defaultMetrics } from '../src/observability/metrics.js';
import { OpsService } from '../src/services/opsService.js';
import { createWebApp } from '../src/webApp.js';
import { redactText } from '../src/security/redaction.js';

let cachedFetch: ((request: Request) => Promise<Response>) | null = null;
let initErrorMessage: string | null = null;

function getOrInitHandler(): { fetch?: (request: Request) => Promise<Response>; error?: string } {
  if (cachedFetch) return { fetch: cachedFetch };
  if (initErrorMessage) return { error: initErrorMessage };

  try {
    // Default smaller pool size in serverless environments unless explicitly overridden
    if (process.env.VERCEL && !process.env.DB_POOL_MAX) {
      process.env.DB_POOL_MAX = '3';
    }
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

    const app = createWebApp({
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
    cachedFetch = app.fetch;
    return { fetch: cachedFetch };
  } catch (err) {
    initErrorMessage = redactText(err instanceof Error ? err.message : 'Server configuration error.');
    return { error: initErrorMessage };
  }
}

export function resetVercelHandlerForTests(): void {
  cachedFetch = null;
  initErrorMessage = null;
}

/**
 * Vercel Node.js Serverless Function Web-Standard entrypoint.
 * Fails closed (503 DEPENDENCY_UNAVAILABLE) if required PostgreSQL or OAuth
 * environment variables are not configured in Vercel Project Settings.
 */
export default {
  async fetch(request: Request): Promise<Response> {
    const { fetch: handler, error } = getOrInitHandler();
    if (!handler) {
      const url = new URL(request.url);
      if (url.pathname === '/healthz') {
        return Response.json(
          { status: 'misconfigured', detail: error ?? 'Missing required environment configuration.' },
          { status: 503, headers: { 'Cache-Control': 'no-store' } },
        );
      }
      return Response.json(
        {
          error: {
            code: 'DEPENDENCY_UNAVAILABLE',
            message: `Server is not configured: ${error ?? 'missing required environment variables'}`,
            retryable: false,
          },
        },
        { status: 503, headers: { 'Cache-Control': 'no-store' } },
      );
    }
    return handler(request);
  },
};
