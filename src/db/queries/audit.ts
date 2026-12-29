import type { PoolClient } from 'pg';
import { runTimedQuery } from '../pool.js';
import type { MetricsRegistry } from '../../observability/metrics.js';

export interface AuditEventSummary {
  audit_event_id: string;
  occurred_at: string;
  actor_id: string;
  actor_type: string;
  request_id: string;
  trace_id: string | null;
  tenant_id: string;
  operation: string;
  target_type: string;
  target_id: string;
  outcome: string;
  change_metadata: Record<string, unknown>;
  server_version: string;
}

export async function queryListAuditEvents(
  client: PoolClient,
  metrics: MetricsRegistry,
  counter: { count: number },
  params: {
    allowedOrgIds: string[];
    targetId?: string | undefined;
    afterOccurredAt?: string | undefined;
    afterAuditEventId?: string | undefined;
    limit: number;
  },
): Promise<{
  items: AuditEventSummary[];
  hasMore: boolean;
  nextCursorData: { occurred_at: string; audit_event_id: string } | null;
}> {
  const conditions: string[] = ['a.tenant_id = ANY($1::text[])'];
  const values: unknown[] = [params.allowedOrgIds];

  if (params.targetId) {
    values.push(params.targetId);
    conditions.push(`a.target_id = $${values.length}`);
  }
  if (params.afterOccurredAt && params.afterAuditEventId) {
    values.push(params.afterOccurredAt, params.afterAuditEventId);
    const pTs = `$${values.length - 1}`;
    const pId = `$${values.length}`;
    conditions.push(`(a.occurred_at, a.audit_event_id) < (${pTs}::timestamptz, ${pId}::uuid)`);
  }

  values.push(params.limit + 1);
  const limitParam = `$${values.length}`;

  const res = await runTimedQuery<{
    audit_event_id: string;
    occurred_at: Date;
    occurred_at_text: string;
    actor_id: string;
    actor_type: string;
    request_id: string;
    trace_id: string | null;
    tenant_id: string;
    operation: string;
    target_type: string;
    target_id: string;
    outcome: string;
    change_metadata: Record<string, unknown>;
    server_version: string;
  }>(
    client,
    `
    SELECT
      a.audit_event_id::text AS audit_event_id,
      a.occurred_at,
      to_char(a.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at_text,
      a.actor_id,
      a.actor_type,
      a.request_id,
      a.trace_id,
      a.tenant_id,
      a.operation,
      a.target_type,
      a.target_id,
      a.outcome,
      a.change_metadata,
      a.server_version
    FROM integration_mcp.audit_event a
    WHERE ${conditions.join(' AND ')}
    ORDER BY a.occurred_at DESC, a.audit_event_id DESC
    LIMIT ${limitParam}
    `,
    values,
    metrics,
    counter,
  );

  const hasMore = res.rows.length > params.limit;
  const sliced = hasMore ? res.rows.slice(0, params.limit) : res.rows;
  const last = sliced[sliced.length - 1];

  return {
    items: sliced.map((r) => ({
      audit_event_id: r.audit_event_id,
      occurred_at: r.occurred_at.toISOString(),
      actor_id: r.actor_id,
      actor_type: r.actor_type,
      request_id: r.request_id,
      trace_id: r.trace_id,
      tenant_id: r.tenant_id,
      operation: r.operation,
      target_type: r.target_type,
      target_id: r.target_id,
      outcome: r.outcome,
      change_metadata: r.change_metadata,
      server_version: r.server_version,
    })),
    hasMore,
    nextCursorData: hasMore && last
      ? { occurred_at: last.occurred_at_text, audit_event_id: last.audit_event_id }
      : null,
  };
}
