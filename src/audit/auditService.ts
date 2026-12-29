import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { AuthContext } from '../auth/context.js';
import type { Logger } from '../observability/logger.js';
import { redactObject } from '../security/redaction.js';

export interface SuccessAuditInput {
  auth: AuthContext;
  tenantId: string;
  operation: string;
  targetType: string;
  targetId: string;
  idempotencyKey?: string | undefined;
  changeMetadata: Record<string, unknown>;
  serverVersion: string;
}

export interface AuditWriter {
  insertSuccessAuditEvent(client: PoolClient, input: SuccessAuditInput): Promise<string>;
}

function hashIdempotencyKey(key: string | undefined): string | null {
  if (!key) return null;
  return createHash('sha256').update(key).digest('hex');
}

/**
 * Inserts the mandatory success audit record inside the caller's active PostgreSQL
 * write transaction. If this insert fails for ANY reason, the caller's transaction
 * MUST roll back so no committed domain write can exist without its audit record.
 */
export async function insertSuccessAuditEvent(
  client: PoolClient,
  input: SuccessAuditInput,
): Promise<string> {
  const auditEventId = randomUUID();
  const safeMeta = redactObject(input.changeMetadata);

  await client.query(
    `
    INSERT INTO integration_mcp.audit_event (
      audit_event_id,
      occurred_at,
      actor_id,
      actor_type,
      request_id,
      trace_id,
      tenant_id,
      operation,
      target_type,
      target_id,
      outcome,
      idempotency_key_hash,
      change_metadata,
      server_version
    )
    VALUES ($1, clock_timestamp(), $2, $3, $4, $5, $6, $7, $8, $9, 'success', $10, $11::jsonb, $12)
    `,
    [
      auditEventId,
      input.auth.principalId,
      input.auth.actorType,
      input.auth.requestId,
      input.auth.traceId,
      input.tenantId,
      input.operation,
      input.targetType,
      input.targetId,
      hashIdempotencyKey(input.idempotencyKey),
      JSON.stringify(safeMeta),
      input.serverVersion,
    ],
  );

  return auditEventId;
}

export const defaultAuditWriter: AuditWriter = {
  insertSuccessAuditEvent,
};

/**
 * Emits a separately durable attempt/failure record to the structured stderr log sink.
 * Because a rolled-back PostgreSQL transaction cannot preserve rows written inside it,
 * failure and denial attempts MUST go through a separate channel and NEVER emit a
 * misleading `outcome: 'success'` audit row.
 */
export function recordAttemptOutcome(
  logger: Logger,
  input: {
    auth: AuthContext;
    operation: string;
    targetType: string;
    targetId: string | null;
    outcome: 'denied' | 'failed' | 'conflict' | 'stale_version' | 'replay';
    errorCode?: string;
    writeOperation: boolean;
  },
): void {
  logger.warn('mcp.write_attempt', {
    request_id: input.auth.requestId,
    trace_id: input.auth.traceId,
    actor_id: input.auth.principalId,
    actor_type: input.auth.actorType,
    operation: input.operation,
    target_type: input.targetType,
    target_id: input.targetId,
    outcome: input.outcome,
    error_code: input.errorCode ?? null,
    write_operation: input.writeOperation,
  });
}
