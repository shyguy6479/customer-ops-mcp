import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { loadConfig } from './config.js';
import { buildStdioAuthContext } from './auth/context.js';
import { createReadPool, createWritePool } from './db/pool.js';
import { createLogger } from './observability/logger.js';
import { defaultMetrics } from './observability/metrics.js';
import { OpsService } from './services/opsService.js';
import { createOpsMcpServer } from './mcp/server.js';
import { redactText } from './security/redaction.js';

/**
 * Local stdio MCP server entrypoint (MCP TypeScript SDK v2 / 2026-07-28 spec).
 * - Obtains credentials and local principal policy strictly from environment.
 * - Writes all logs strictly to stderr so stdout carries only JSON-RPC frames.
 * - Graceful shutdown drains PostgreSQL connection pools cleanly.
 */
async function main(): Promise<void> {
  const config = loadConfig();
  const logger = createLogger(config.logLevel);
  // Fail fast if local stdio principal/tenant policy is missing
  buildStdioAuthContext(config);

  const readPool = createReadPool(config, defaultMetrics);
  const writePool = createWritePool(config, defaultMetrics);

  const service = new OpsService({
    config,
    readPool,
    writePool,
    logger,
    metrics: defaultMetrics,
  });

  const handle = serveStdio(() =>
    createOpsMcpServer({
      serverName: config.serverName,
      serverVersion: config.serverVersion,
      service,
      resolveAuth: () => buildStdioAuthContext(config),
      writesEnabled: config.writesEnabled,
    }),
  );

  logger.info('mcp.server.started', {
    transport: 'stdio',
    server_name: config.serverName,
    server_version: config.serverVersion,
    writes_enabled: config.writesEnabled,
    read_target: readPool.redactedTarget,
    write_target: writePool ? writePool.redactedTarget : null,
  });

  let shuttingDown = false;
  const shutdown = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info('mcp.server.stopping', { signal });
    try {
      await handle.close();
    } catch {
      // ignore close errors on shutdown
    }
    await Promise.allSettled([readPool.end(), writePool ? writePool.end() : Promise.resolve()]);
    process.exit(0);
  };

  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
}

main().catch((err) => {
  process.stderr.write(
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: 'error',
      event: 'mcp.server.fatal',
      message: redactText(err instanceof Error ? err.message : String(err)),
    }) + '\n',
  );
  process.exit(1);
});
