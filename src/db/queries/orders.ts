import type { PoolClient } from 'pg';
import { runTimedQuery } from '../pool.js';
import type { MetricsRegistry } from '../../observability/metrics.js';
import {
  normalizeCurrency,
  normalizeInvoiceStatus,
  normalizeOrderState,
  type NormalizedInvoiceStatus,
  type NormalizedOrderState,
} from '../../domain/normalizers.js';

export interface OrderSummary {
  order_no: string;
  org_id: string;
  state: NormalizedOrderState;
  raw_state: string | null;
  cancelled_flag: boolean | null;
  order_date_local_naive: string;
  order_date_timezone_warning: string;
  total_cents: number;
  currency: string | null;
  updated_at: string;
  anomalies: string[];
}

export interface OrderDetail extends OrderSummary {
  invoices: Array<{
    invoice_id: string;
    status: NormalizedInvoiceStatus;
    raw_status: string | null;
    is_considered_open: boolean;
    due_date: string | null;
    paid_at: string | null;
    amount: string;
    currency: string | null;
    deleted: boolean;
    anomalies: string[];
  }>;
}

interface OrderRow {
  order_no: string;
  org_id: string;
  state: string | null;
  order_date_text: string;
  cancelled: boolean | null;
  total_cents: number;
  currency: string | null;
  updated_at: Date;
}

function mapOrderRow(r: OrderRow): OrderSummary {
  const norm = normalizeOrderState(r.state, r.cancelled);
  const anomalies = [...norm.anomalies, 'naive_timestamp_without_timezone'];
  if (r.currency && r.currency.trim() !== r.currency.trim().toUpperCase()) {
    anomalies.push('lowercase_currency_normalized');
  }
  return {
    order_no: r.order_no,
    org_id: String(r.org_id),
    state: norm.state,
    raw_state: r.state,
    cancelled_flag: r.cancelled,
    order_date_local_naive: r.order_date_text,
    order_date_timezone_warning: 'Source column orders_legacy.order_date is timestamp without time zone; UTC offset is unconfirmed.',
    total_cents: r.total_cents,
    currency: normalizeCurrency(r.currency),
    updated_at: r.updated_at.toISOString(),
    anomalies,
  };
}

/**
 * Lists orders strictly scoped by public.orders_legacy.org_id.
 * Intentionally NEVER uses the misleading public.orders_legacy.customer column
 * and omits sensitive internal_cost_cents (also revoked from mcp_read_role).
 */
export async function queryListOrders(
  client: PoolClient,
  metrics: MetricsRegistry,
  counter: { count: number },
  params: {
    allowedOrgIds: string[];
    state?: NormalizedOrderState | undefined;
    afterOrderDate?: string | undefined;
    afterOrderNo?: string | undefined;
    limit: number;
  },
): Promise<{ items: OrderSummary[]; hasMore: boolean; nextCursorData: { order_date: string; order_no: string } | null }> {
  const conditions: string[] = ['o.org_id = ANY($1::bigint[])'];
  const values: unknown[] = [params.allowedOrgIds];

  if (params.state) {
    if (params.state === 'unknown') {
      conditions.push(`(o.state IS NULL OR trim(o.state) = '' OR upper(trim(o.state)) NOT IN ('OPEN','PROCESSING','SHIPPED','CANCELLED','DRAFT'))`);
    } else {
      values.push(params.state.toUpperCase());
      conditions.push(`upper(trim(COALESCE(o.state, ''))) = $${values.length}`);
    }
  }
  if (params.afterOrderDate && params.afterOrderNo) {
    values.push(params.afterOrderDate, params.afterOrderNo);
    const pDate = `$${values.length - 1}`;
    const pNo = `$${values.length}`;
    conditions.push(`(o.order_date, o.order_no) < (${pDate}::timestamp, ${pNo}::text)`);
  }

  values.push(params.limit + 1);
  const limitParam = `$${values.length}`;

  const res = await runTimedQuery<OrderRow>(
    client,
    `
    SELECT
      o.order_no,
      o.org_id::text AS org_id,
      o.state,
      to_char(o.order_date, 'YYYY-MM-DD"T"HH24:MI:SS') AS order_date_text,
      o.cancelled,
      o.total_cents,
      o.currency,
      o.updated_at
    FROM public.orders_legacy o
    WHERE ${conditions.join(' AND ')}
    ORDER BY o.order_date DESC, o.order_no DESC
    LIMIT ${limitParam}
    `,
    values,
    metrics,
    counter,
  );

  const hasMore = res.rows.length > params.limit;
  const sliced = hasMore ? res.rows.slice(0, params.limit) : res.rows;
  const items = sliced.map(mapOrderRow);
  const last = sliced[sliced.length - 1];

  return {
    items,
    hasMore,
    nextCursorData: hasMore && last ? { order_date: last.order_date_text, order_no: last.order_no } : null,
  };
}

export async function queryGetOrder(
  client: PoolClient,
  metrics: MetricsRegistry,
  counter: { count: number },
  params: { allowedOrgIds: string[]; orderNo: string },
): Promise<OrderDetail | null> {
  const res = await runTimedQuery<OrderRow>(
    client,
    `
    SELECT
      o.order_no,
      o.org_id::text AS org_id,
      o.state,
      to_char(o.order_date, 'YYYY-MM-DD"T"HH24:MI:SS') AS order_date_text,
      o.cancelled,
      o.total_cents,
      o.currency,
      o.updated_at
    FROM public.orders_legacy o
    WHERE o.order_no = $1
      AND o.org_id = ANY($2::bigint[])
    `,
    [params.orderNo, params.allowedOrgIds],
    metrics,
    counter,
  );
  const row = res.rows[0];
  if (!row) return null;

  const invRes = await runTimedQuery<{
    id: string;
    invoice_status: string | null;
    paid_at: Date | null;
    due_dt_text: string | null;
    amount: string;
    currency: string | null;
    deleted: boolean;
  }>(
    client,
    `
    SELECT
      i.id::text AS id,
      i.invoice_status,
      i.paid_at,
      to_char(i.due_dt, 'YYYY-MM-DD') AS due_dt_text,
      i.amount::text AS amount,
      i.currency,
      i.deleted
    FROM public.invoice i
    WHERE i.order_no = $1
    ORDER BY i.due_dt ASC NULLS LAST, i.id ASC
    LIMIT 100
    `,
    [row.order_no],
    metrics,
    counter,
  );

  return {
    ...mapOrderRow(row),
    invoices: invRes.rows.map((ir) => {
      const paidIso = ir.paid_at ? ir.paid_at.toISOString() : null;
      const norm = normalizeInvoiceStatus(ir.invoice_status, paidIso, ir.due_dt_text, ir.deleted);
      return {
        invoice_id: ir.id,
        status: norm.status,
        raw_status: ir.invoice_status,
        is_considered_open: norm.isConsideredOpen,
        due_date: ir.due_dt_text,
        paid_at: paidIso,
        amount: ir.amount,
        currency: normalizeCurrency(ir.currency),
        deleted: ir.deleted,
        anomalies: norm.anomalies,
      };
    }),
  };
}
