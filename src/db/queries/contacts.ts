import type { PoolClient } from 'pg';
import { runTimedQuery } from '../pool.js';
import type { MetricsRegistry } from '../../observability/metrics.js';
import { pickContactEmail } from '../../domain/normalizers.js';

export interface ContactSummary {
  contact_id: string;
  org_id: string;
  full_name: string | null;
  primary_email: string | null;
  secondary_email: string | null;
  phone: string | null;
  status_raw: string | null;
  is_deleted: boolean;
  deleted_at: string | null;
  duplicate_group_size: number;
  anomalies: string[];
  created_at: string;
}

interface ContactRow {
  contact_id: string;
  org_ref: string;
  email_address: string | null;
  email: string | null;
  full_name: string | null;
  phone: string | null;
  status_txt: string | null;
  DeletedAt: Date | null;
  created_at: Date;
}

function escapeLike(input: string): string {
  return input.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_');
}

/**
 * Searches public.customer_contacts strictly within the caller's authorised org_ref scope.
 * Intentionally omits excluded/high-sensitivity columns (tax_id_last4, ssn_hash, notes).
 * Orphan contacts (org_ref NULL or non-matching) are excluded by tenant scoping.
 */
export async function querySearchContacts(
  client: PoolClient,
  metrics: MetricsRegistry,
  counter: { count: number },
  params: {
    allowedOrgIds: string[];
    email?: string | undefined;
    namePrefix?: string | undefined;
    includeDeleted: boolean;
    limit: number;
    afterContactId?: string | undefined;
  },
): Promise<{ items: ContactSummary[]; hasMore: boolean; nextAfterContactId: string | null }> {
  const conditions: string[] = ['c.org_ref = ANY($1::bigint[])'];
  const values: unknown[] = [params.allowedOrgIds];

  if (!params.includeDeleted) {
    conditions.push('c."DeletedAt" IS NULL');
  }
  if (params.email) {
    values.push(params.email.trim().toLowerCase());
    const p = `$${values.length}`;
    conditions.push(`(lower(trim(COALESCE(c.email_address, ''))) = ${p} OR lower(trim(COALESCE(c.email, ''))) = ${p})`);
  }
  if (params.namePrefix) {
    values.push(`${escapeLike(params.namePrefix.trim())}%`);
    conditions.push(`c.full_name ILIKE $${values.length} ESCAPE '\\'`);
  }
  if (params.afterContactId) {
    values.push(params.afterContactId);
    conditions.push(`c.contact_id > $${values.length}::uuid`);
  }

  values.push(params.limit + 1);
  const limitParam = `$${values.length}`;

  const res = await runTimedQuery<ContactRow>(
    client,
    `
    SELECT
      c.contact_id::text AS contact_id,
      c.org_ref::text AS org_ref,
      c.email_address,
      c.email,
      c.full_name,
      c.phone,
      c.status_txt,
      c."DeletedAt",
      c.created_at
    FROM public.customer_contacts c
    WHERE ${conditions.join(' AND ')}
    ORDER BY c.contact_id ASC
    LIMIT ${limitParam}
    `,
    values,
    metrics,
    counter,
  );

  const hasMore = res.rows.length > params.limit;
  const sliced = hasMore ? res.rows.slice(0, params.limit) : res.rows;

  // Detect duplicates within this tenant scope by lowercased email/name among active contacts
  const emailKeys = new Set<string>();
  const rowNormalized = sliced.map((r) => {
    const picked = pickContactEmail(r.email_address, r.email);
    if (picked.primaryEmail) emailKeys.add(picked.primaryEmail.toLowerCase());
    return { r, picked };
  });

  const emailDupCounts = new Map<string, number>();
  if (emailKeys.size > 0) {
    const countRes = await runTimedQuery<{ norm_email: string; cnt: number }>(
      client,
      `
      SELECT lower(trim(COALESCE(NULLIF(trim(email_address), ''), NULLIF(trim(email), '')))) AS norm_email,
             count(*)::int AS cnt
      FROM public.customer_contacts
      WHERE org_ref = ANY($1::bigint[])
        AND "DeletedAt" IS NULL
        AND (
          lower(trim(COALESCE(email_address, ''))) = ANY($2::text[])
          OR lower(trim(COALESCE(email, ''))) = ANY($2::text[])
        )
      GROUP BY 1
      `,
      [params.allowedOrgIds, Array.from(emailKeys)],
      metrics,
      counter,
    );
    for (const row of countRes.rows) {
      if (row.norm_email) emailDupCounts.set(row.norm_email, row.cnt);
    }
  }

  const items: ContactSummary[] = rowNormalized.map(({ r, picked }) => {
    const anomalies = [...picked.anomalies];
    if (r.full_name === '') anomalies.push('empty_string_full_name');
    else if (r.full_name === null) anomalies.push('null_full_name');
    if (r.status_txt === '') anomalies.push('empty_string_status');
    else if (r.status_txt === null) anomalies.push('null_status');
    if (r.DeletedAt !== null) anomalies.push('soft_deleted');

    const dupCount = picked.primaryEmail
      ? (emailDupCounts.get(picked.primaryEmail.toLowerCase()) ?? 1)
      : 1;
    if (dupCount > 1) anomalies.push('duplicate_email_in_tenant_scope');

    return {
      contact_id: r.contact_id,
      org_id: String(r.org_ref),
      full_name: r.full_name,
      primary_email: picked.primaryEmail,
      secondary_email: picked.secondaryEmail,
      phone: r.phone,
      status_raw: r.status_txt,
      is_deleted: r.DeletedAt !== null,
      deleted_at: r.DeletedAt ? r.DeletedAt.toISOString() : null,
      duplicate_group_size: dupCount,
      anomalies,
      created_at: r.created_at.toISOString(),
    };
  });

  const last = items[items.length - 1];
  return {
    items,
    hasMore,
    nextAfterContactId: hasMore && last ? last.contact_id : null,
  };
}
