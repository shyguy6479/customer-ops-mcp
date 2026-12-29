import pg, { type Pool, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import type { AppConfig } from '../config.js';
import { mapDbError } from '../errors.js';
import type { MetricsRegistry } from '../observability/metrics.js';
import { redactDsn } from '../security/redaction.js';

export interface InstrumentedPool {
  readonly kind: 'read' | 'write';
  readonly pool: Pool;
  readonly statementTimeoutMs: number;
  readonly idleInTxTimeoutMs: number;
  readonly redactedTarget: string;
  connectClient(): Promise<PoolClient>;
  end(): Promise<void>;
}

function buildPool(
  kind: 'read' | 'write',
  connectionString: string,
  config: AppConfig,
  metrics: MetricsRegistry,
): InstrumentedPool {
  const pool = new pg.Pool({
    connectionString,
    max: config.dbPoolMax,
    connectionTimeoutMillis: config.dbConnectTimeoutMs,
    idleTimeoutMillis: 30_000,
    allowExitOnIdle: true,
    application_name: `${config.serverName}-${kind}`,
  });

  // Never crash the process on an idle client error; surface safely via metrics/logs when used.
  pool.on('error', () => {
    // Intentionally silent of raw DSN/error payload; handled per-operation on checkout.
  });

  return {
    kind,
    pool,
    statementTimeoutMs: config.dbStatementTimeoutMs,
    idleInTxTimeoutMs: config.dbIdleInTxTimeoutMs,
    redactedTarget: redactDsn(connectionString),
    async connectClient(): Promise<PoolClient> {
      const start = performance.now();
      try {
        const client = await pool.connect();
        metrics.recordDbPoolWait((performance.now() - start) / 1000);
        return client;
      } catch (err) {
        metrics.recordDbPoolWait((performance.now() - start) / 1000);
        const mapped = mapDbError(err);
        if (mapped.code === 'TIMEOUT') metrics.recordDbTimeout();
        throw mapped;
      }
    },
    async end(): Promise<void> {
      await pool.end();
    },
  };
}

export function createReadPool(config: AppConfig, metrics: MetricsRegistry): InstrumentedPool {
  return buildPool('read', config.databaseReadUrl, config, metrics);
}

/**
 * Only creates a write pool when MCP_WRITES_ENABLED === true AND DATABASE_WRITE_URL is set.
 * Fails closed otherwise so read-only deployments never hold write credentials in memory.
 */
export function createWritePool(config: AppConfig, metrics: MetricsRegistry): InstrumentedPool | null {
  if (!config.writesEnabled || !config.databaseWriteUrl) {
    return null;
  }
  return buildPool('write', config.databaseWriteUrl, config, metrics);
}

export async function runTimedQuery<R extends QueryResultRow = QueryResultRow>(
  client: PoolClient,
  sql: string,
  values: readonly unknown[],
  metrics: MetricsRegistry,
  counter?: { count: number },
): Promise<QueryResult<R>> {
  const start = performance.now();
  try {
    const result = await client.query<R>(sql, [...values]);
    if (counter) counter.count += 1;
    metrics.recordDbQuery((performance.now() - start) / 1000);
    return result;
  } catch (err) {
    if (counter) counter.count += 1;
    metrics.recordDbQuery((performance.now() - start) / 1000);
    const mapped = mapDbError(err);
    if (mapped.code === 'TIMEOUT') metrics.recordDbTimeout();
    throw mapped;
  }
}
