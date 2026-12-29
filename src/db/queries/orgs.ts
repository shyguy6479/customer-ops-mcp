import type { PoolClient } from 'pg';
import { runTimedQuery } from '../pool.js';
import type { MetricsRegistry } from '../../observability/metrics.js';
import { normalizeNameKey, normalizeOrgActiveFlag, type NormalizedOrgActiveStatus } from '../../domain/normalizers.js';

export interface OrgSummary {
  org_id: string;
  org_name: string;
  raw_active_flag: string | null;
  active_status: NormalizedOrgActiveStatus;
  tier: string | null;
  region: string | null;
  legacy_code: string | null;
  created_at: string;
  possible_duplicate_org_ids: string[];
  anomalies: string[];
}

export interface OrgDetail extends OrgSummary {
  counts: {
    active_contacts: number;
    open_orders: number;
    open_invoices: number;
    open_tickets: number;
  };
}

interface OrgRow {
  orgid: string;
  OrgName: string;
  active_flag: string | null;
  meta: Record<string, unknown> | null;
  created: Date;
}

function escapeLike(input: string): string {
  return input.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

function mapOrgRow(row: OrgRow, dupMap: Map<string, string[]>): OrgSummary {
  const activeStatus = normalizeOrgActiveFlag(row.active_flag);
  const anomalies: string[] = [];
  if (activeStatus === 'unknown') {
    anomalies.push('active_flag_null_or_unrecognized');
  }
  const key = normalizeNameKey(row.OrgName);
  const matches = (dupMap.get(key) ?? []).filter((id) => id !== String(row.orgid));
  if (matches.length > 0) {
    anomalies.push('punctuation_duplicate_name_in_scope');
  }
  const meta = row.meta ?? {};
  return {
    org_id: String(row.orgid),
    org_name: row.OrgName,
    raw_active_flag: row.active_flag ? row.active_flag.trim() : null,
    active_status: activeStatus,
    tier: typeof meta.tier === 'string' ? meta.tier : null,
    region: typeof meta.region === 'string' ? meta.region : null,
    legacy_code: typeof meta.legacy_code === 'string' ? meta.legacy_code : null,
    created_at: row.created.toISOString(),
    possible_duplicate_org_ids: matches,
    anomalies,
  };
}

export async function querySearchOrganisations(
  client: PoolClient,
  metrics: MetricsRegistry,
  counter: { count: number },
  params: {
    allowedOrgIds: string[];
    query?: string | undefined;
    includeInactive: boolean;
    limit: number;
    afterOrgId?: string | undefined;
  },
): Promise<{ items: OrgSummary[]; hasMore: boolean; nextAfterOrgId: string | null }> {
  const conditions: string[] = ['o."orgid" = ANY($1::bigint[])'];
  const values: unknown[] = [params.allowedOrgIds];

  if (!params.includeInactive) {
    // Keep NULL active_flag visible so ambiguous orgs aren't silently hidden; only exclude explicit 'N'.
    conditions.push(`(o.active_flag IS NULL OR upper(trim(o.active_flag)) <> 'N')`);
  }
  if (params.query) {
    values.push(`%${escapeLike(params.query)}%`);
    conditions.push(`o."OrgName" ILIKE $${values.length} ESCAPE '\\'`);
  }
  if (params.afterOrgId) {
    values.push(params.afterOrgId);
    conditions.push(`o."orgid" > $${values.length}::bigint`);
  }

  values.push(params.limit + 1);
  const limitParam = `$${values.length}`;

  const res = await runTimedQuery<OrgRow>(
    client,
    `
    SELECT o."orgid"::text AS "orgid", o."OrgName", o.active_flag, o.meta, o.created
    FROM public.org o
    WHERE ${conditions.join(' AND ')}
    ORDER BY o."orgid" ASC
    LIMIT ${limitParam}
    `,
    values,
    metrics,
    counter,
  );

  // Bounded sibling duplicate detection within the caller's authorised scope only
  const siblingRes = await runTimedQuery<{ orgid: string; OrgName: string }>(
    client,
    `
    SELECT o."orgid"::text AS "orgid", o."OrgName"
    FROM public.org o
    WHERE o."orgid" = ANY($1::bigint[])
    ORDER BY o."orgid" ASC
    LIMIT 200
    `,
    [params.allowedOrgIds],
    metrics,
    counter,
  );
  const dupMap = new Map<string, string[]>();
  for (const s of siblingRes.rows) {
    const key = normalizeNameKey(s.OrgName);
    const list = dupMap.get(key) ?? [];
    list.push(String(s.orgid));
    dupMap.set(key, list);
  }

  const hasMore = res.rows.length > params.limit;
  const sliced = hasMore ? res.rows.slice(0, params.limit) : res.rows;
  const items = sliced.map((r) => mapOrgRow(r, dupMap));
  const last = items[items.length - 1];
  return {
    items,
    hasMore,
    nextAfterOrgId: hasMore && last ? last.org_id : null,
  };
}

export async function queryGetOrganisation(
  client: PoolClient,
  metrics: MetricsRegistry,
  counter: { count: number },
  params: { allowedOrgIds: string[]; orgId: string },
): Promise<OrgDetail | null> {
  const res = await runTimedQuery<OrgRow>(
    client,
    `
    SELECT o."orgid"::text AS "orgid", o."OrgName", o.active_flag, o.meta, o.created
    FROM public.org o
    WHERE o."orgid" = $1::bigint
      AND o."orgid" = ANY($2::bigint[])
    `,
    [params.orgId, params.allowedOrgIds],
    metrics,
    counter,
  );
  const row = res.rows[0];
  if (!row) return null;

  const siblingRes = await runTimedQuery<{ orgid: string; OrgName: string }>(
    client,
    `
    SELECT o."orgid"::text AS "orgid", o."OrgName"
    FROM public.org o
    WHERE o."orgid" = ANY($1::bigint[])
    LIMIT 200
    `,
    [params.allowedOrgIds],
    metrics,
    counter,
  );
  const dupMap = new Map<string, string[]>();
  for (const s of siblingRes.rows) {
    const key = normalizeNameKey(s.OrgName);
    const list = dupMap.get(key) ?? [];
    list.push(String(s.orgid));
    dupMap.set(key, list);
  }

  const countsRes = await runTimedQuery<{
    active_contacts: number;
    open_orders: number;
    open_invoices: number;
    open_tickets: number;
  }>(
    client,
    `
    SELECT
      (SELECT count(*)::int FROM public.customer_contacts c
        WHERE c.org_ref = $1::bigint AND c."DeletedAt" IS NULL) AS active_contacts,
      (SELECT count(*)::int FROM public.orders_legacy ol
        WHERE ol.org_id = $1::bigint
          AND COALESCE(ol.cancelled, false) = false
          AND upper(trim(COALESCE(ol.state, ''))) IN ('OPEN', 'PROCESSING')) AS open_orders,
      (SELECT count(*)::int FROM public.invoice i
        JOIN public.orders_legacy ol ON ol.order_no = i.order_no
        WHERE ol.org_id = $1::bigint
          AND i.deleted = false
          AND upper(trim(COALESCE(i.invoice_status, ''))) IN ('OPEN', 'UNPAID', 'OVERDUE', 'PARTIAL')) AS open_invoices,
      (SELECT count(*)::int FROM public.tickets t
        WHERE t.account_id = $1::bigint
          AND (lower(trim(COALESCE(t.status, ''))) IN ('open', 'pending', 'waiting_customer')
               OR t.status_code IN (10, 20, 30))) AS open_tickets
    `,
    [params.orgId],
    metrics,
    counter,
  );

  const c = countsRes.rows[0] ?? {
    active_contacts: 0,
    open_orders: 0,
    open_invoices: 0,
    open_tickets: 0,
  };

  return {
    ...mapOrgRow(row, dupMap),
    counts: c,
  };
}
