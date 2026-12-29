import type { PoolClient } from 'pg';
import { mapDbError } from '../errors.js';
import type { MetricsRegistry } from '../observability/metrics.js';
import type { InstrumentedPool } from './pool.js';

/**
 * Executes a callback inside an explicit READ ONLY PostgreSQL transaction with
 * conservative local statement and idle-in-transaction timeouts.
 * Provides defense in depth alongside PostgreSQL role privileges and role-level
 * default_transaction_read_only = on.
 */
export async function withReadTransaction<T>(
  db: InstrumentedPool,
  metrics: MetricsRegistry,
  fn: (client: PoolClient) => Promise<T>,
  options?: { statementTimeoutMs?: number },
): Promise<T> {
  const client = await db.connectClient();
  const stmtMs = Math.max(100, Math.min(options?.statementTimeoutMs ?? db.statementTimeoutMs, 60_000));
  const idleMs = Math.max(500, Math.min(db.idleInTxTimeoutMs, 60_000));
  let broken = false;

  try {
    await client.query('BEGIN READ ONLY');
    await client.query('SELECT pg_catalog.set_config($1, $2, true)', ['statement_timeout', String(stmtMs)]);
    await client.query('SELECT pg_catalog.set_config($1, $2, true)', ['idle_in_transaction_session_timeout', String(idleMs)]);
    await client.query('SELECT pg_catalog.set_config($1, $2, true)', ['search_path', 'pg_catalog']);

    const result = await fn(client);
    await client.query('ROLLBACK');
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
