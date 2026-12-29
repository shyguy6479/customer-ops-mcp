import type { PoolClient } from 'pg';
import { runTimedQuery } from '../pool.js';
import type { MetricsRegistry } from '../../observability/metrics.js';
import {
  normalizeCurrency,
  normalizeInvoiceStatus,
  OPEN_INVOICE_STATUS_TOKENS,
  type NormalizedInvoiceStatus,
} from '../../domain/normalizers.js';

export interface InvoiceSummary {
  invoice_id: string;
  order_no: string | null;
  org_id: string;
  status: NormalizedInvoiceStatus;
  raw_status: string | null;
  is_considered_open: boolean;
  due_date: string | null;
  paid_at: string | null;
  amount: string;
  currency: string | null;
  deleted: boolean;
  updated_at: string;
  anomalies: string[];
}

export interface InvoiceDetail extends InvoiceSummary {
  order_state_raw: string | null;
  order_cancelled_flag: boolean | null;
  order_total_cents: number | null;
  created_at: string;
}

interface InvoiceRow {
  id: string;
  order_no: string | null;
  org_id: string;
  invoice_status: string | null;
  paid_at: Date | null;
  due_dt_text: string | null;
  amount: string;
  currency: string | null;
  deleted: boolean;
  created_at: Date;
  updated_at: Date;
  order_state?: string | null;
  order_cancelled?: boolean | null;
  order_total_cents?: number | null;
}

function mapInvoiceRow(r: InvoiceRow): InvoiceSummary {
  const paidIso = r.paid_at ? r.paid_at.toISOString() : null;
  const norm = normalizeInvoiceStatus(r.invoice_status, paidIso, r.due_dt_text, r.deleted);
  return {
    invoice_id: r.id,
    order_no: r.order_no,
    org_id: String(r.org_id),
    status: norm.status,
    raw_status: r.invoice_status,
    is_considered_open: norm.isConsideredOpen,
    due_date: r.due_dt_text,
    paid_at: paidIso,
    amount: r.amount,
    currency: normalizeCurrency(r.currency),
    deleted: r.deleted,
    updated_at: r.updated_at.toISOString(),
    anomalies: norm.anomalies,
  };
}

/**
 * Finds open/unpaid/overdue/partial invoices visible to the authorised tenant scope.
 * Joins public.orders_legacy on order_no to enforce tenant scoping via o.org_id
 * (orphan invoices without a matching tenant-scoped order are excluded).
 * Excludes sensitive payment_token_last4 (also revoked from mcp_read_role).
 */
export async function queryFindOpenInvoices(
  client: PoolClient,
  metrics: MetricsRegistry,
  counter: { count: number },
  params: {
    allowedOrgIds: string[];
    dueAfter?: string | undefined;
    dueBefore?: string | undefined;
    includeSentinelDates: boolean;
    afterDueDate?: string | undefined;
    afterInvoiceId?: string | undefined;
    limit: number;
  },
): Promise<{ items: InvoiceSummary[]; hasMore: boolean; nextCursorData: { due_dt: string; invoice_id: string } | null }> {
  const conditions: string[] = [
    'o.org_id = ANY($1::bigint[])',
    'i.deleted = false',
    `upper(trim(COALESCE(i.invoice_status, ''))) = ANY($2::text[])`,
  ];
  const values: unknown[] = [params.allowedOrgIds, [...OPEN_INVOICE_STATUS_TOKENS]];

  if (!params.includeSentinelDates) {
    conditions.push(`(i.due_dt IS NULL OR i.due_dt NOT IN ('1900-01-01'::date, '9999-12-31'::date))`);
  }
  if (params.dueAfter) {
    values.push(params.dueAfter);
    conditions.push(`i.due_dt >= $${values.length}::date`);
  }
  if (params.dueBefore) {
    values.push(params.dueBefore);
    conditions.push(`i.due_dt <= $${values.length}::date`);
  }
  if (params.afterDueDate && params.afterInvoiceId) {
    values.push(params.afterDueDate, params.afterInvoiceId);
    const pDue = `$${values.length - 1}`;
    const pId = `$${values.length}`;
    conditions.push(`(COALESCE(i.due_dt, '9999-12-31'::date), i.id) > (${pDue}::date, ${pId}::bigint)`);
  }

  values.push(params.limit + 1);
  const limitParam = `$${values.length}`;

  const res = await runTimedQuery<InvoiceRow>(
    client,
    `
    SELECT
      i.id::text AS id,
      i.order_no,
      o.org_id::text AS org_id,
      i.invoice_status,
      i.paid_at,
      to_char(i.due_dt, 'YYYY-MM-DD') AS due_dt_text,
      i.amount::text AS amount,
      i.currency,
      i.deleted,
      i.created_at,
      i.updated_at
    FROM public.invoice i
    JOIN public.orders_legacy o ON o.order_no = i.order_no
    WHERE ${conditions.join(' AND ')}
    ORDER BY COALESCE(i.due_dt, '9999-12-31'::date) ASC, i.id ASC
    LIMIT ${limitParam}
    `,
    values,
    metrics,
    counter,
  );

  const hasMore = res.rows.length > params.limit;
  const sliced = hasMore ? res.rows.slice(0, params.limit) : res.rows;
  const items = sliced.map(mapInvoiceRow);
  const last = sliced[sliced.length - 1];

  return {
    items,
    hasMore,
    nextCursorData: hasMore && last
      ? { due_dt: last.due_dt_text ?? '9999-12-31', invoice_id: last.id }
      : null,
  };
}

export async function queryGetInvoice(
  client: PoolClient,
  metrics: MetricsRegistry,
  counter: { count: number },
  params: { allowedOrgIds: string[]; invoiceId: string },
): Promise<InvoiceDetail | null> {
  const res = await runTimedQuery<InvoiceRow>(
    client,
    `
    SELECT
      i.id::text AS id,
      i.order_no,
      o.org_id::text AS org_id,
      i.invoice_status,
      i.paid_at,
      to_char(i.due_dt, 'YYYY-MM-DD') AS due_dt_text,
      i.amount::text AS amount,
      i.currency,
      i.deleted,
      i.created_at,
      i.updated_at,
      o.state AS order_state,
      o.cancelled AS order_cancelled,
      o.total_cents AS order_total_cents
    FROM public.invoice i
    JOIN public.orders_legacy o ON o.order_no = i.order_no
    WHERE i.id = $1::bigint
      AND o.org_id = ANY($2::bigint[])
    `,
    [params.invoiceId, params.allowedOrgIds],
    metrics,
    counter,
  );
  const row = res.rows[0];
  if (!row) return null;

  return {
    ...mapInvoiceRow(row),
    order_state_raw: row.order_state ?? null,
    order_cancelled_flag: row.order_cancelled ?? null,
    order_total_cents: row.order_total_cents ?? null,
    created_at: row.created_at.toISOString(),
  };
}
