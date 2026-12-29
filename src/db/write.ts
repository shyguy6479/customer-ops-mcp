import type { PoolClient } from 'pg';
import { AppError, mapDbError } from '../errors.js';
import type { MetricsRegistry } from '../observability/metrics.js';
import type { InstrumentedPool } from './pool.js';

/**
 * Executes a callback inside a single atomic READ WRITE PostgreSQL transaction.
 * Fails closed unless writesEnabled === true AND a dedicated write pool exists.
 * Domain mutation + success audit row MUST run inside the same callback so
 * any audit failure forces PostgreSQL ROLLBACK of the domain write.
 */
export async function withWriteTransaction<T>(
  writesEnabled: boolean,
  writePool: InstrumentedPool | null,
  metrics: MetricsRegistry,
  fn: (client: PoolClient) => Promise<T>,
  options?: { statementTimeoutMs?: number },
): Promise<T> {
  if (!writesEnabled || !writePool) {
    metrics.recordWriteDenial();
    throw new AppError('WRITE_DISABLED', 'Write operations are disabled on this deployment (MCP_WRITES_ENABLED is not true).');
  }
  if (writePool.kind !== 'write') {
    metrics.recordWriteDenial();
    throw new AppError('WRITE_DISABLED', 'Refusing to execute a write on a read-only pool.');
  }

  const client = await writePool.connectClient();
  const stmtMs = Math.max(100, Math.min(options?.statementTimeoutMs ?? writePool.statementTimeoutMs, 60_000));
  const idleMs = Math.max(500, Math.min(writePool.idleInTxTimeoutMs, 60_000));
  let broken = false;

  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_catalog.set_config($1, $2, true)', ['statement_timeout', String(stmtMs)]);
    await client.query('SELECT pg_catalog.set_config($1, $2, true)', ['idle_in_transaction_session_timeout', String(idleMs)]);
    await client.query('SELECT pg_catalog.set_config($1, $2, true)', ['search_path', 'pg_catalog']);

    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      broken = true;
    }
    const mapped = mapDbError(err);
    if (mapped.code === 'TIMEOUT') metrics.recordDbTimeout();
    throw mapped;
  } finally {
    client.release(broken);
  }
}
