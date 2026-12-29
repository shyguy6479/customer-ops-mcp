/**
 * Verified legacy-schema normalization helpers.
 * Centralizes messy column interpretations so MCP callers never have to
 * reproduce fragile SQL logic. Every ambiguity is surfaced explicitly via
 * `anomalies` / `status_conflict` flags instead of silently guessed away.
 */

export type NormalizedOrgActiveStatus = 'active' | 'inactive' | 'unknown';

export function normalizeOrgActiveFlag(raw: string | null): NormalizedOrgActiveStatus {
  if (raw === null) return 'unknown';
  const v = raw.trim().toUpperCase();
  if (v === 'Y') return 'active';
  if (v === 'N') return 'inactive';
  return 'unknown';
}

export function normalizeNameKey(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

export function pickContactEmail(
  emailAddress: string | null,
  email: string | null,
): {
  primaryEmail: string | null;
  secondaryEmail: string | null;
  anomalies: string[];
} {
  const e1 = emailAddress?.trim() || null;
  const e2 = email?.trim() || null;
  const anomalies: string[] = [];

  if (e1 && e2 && e1.toLowerCase() !== e2.toLowerCase()) {
    anomalies.push('dual_email_columns_disagree');
    return { primaryEmail: e1, secondaryEmail: e2, anomalies };
  }
  if (!e1 && e2) {
    anomalies.push('populated_only_in_legacy_email_column');
    return { primaryEmail: e2, secondaryEmail: null, anomalies };
  }
  return { primaryEmail: e1, secondaryEmail: null, anomalies };
}

export type NormalizedOrderState =
  | 'open'
  | 'processing'
  | 'shipped'
  | 'cancelled'
  | 'draft'
  | 'unknown';

export function normalizeOrderState(
  rawState: string | null,
  cancelledFlag: boolean | null,
): { state: NormalizedOrderState; anomalies: string[] } {
  const anomalies: string[] = [];
  const s = rawState?.trim().toUpperCase() ?? '';

  let state: NormalizedOrderState = 'unknown';
  if (s === 'OPEN') state = 'open';
  else if (s === 'PROCESSING') state = 'processing';
  else if (s === 'SHIPPED') state = 'shipped';
  else if (s === 'CANCELLED') state = 'cancelled';
  else if (s === 'DRAFT') state = 'draft';
  else anomalies.push('blank_or_unknown_order_state');

  if (state === 'cancelled' && cancelledFlag === null) {
    anomalies.push('cancelled_state_with_null_cancelled_flag');
  } else if (cancelledFlag === true && state !== 'cancelled') {
    anomalies.push('state_conflicts_with_cancelled_true');
    // Surface conflict explicitly; treat as cancelled only in anomaly note, not silently.
  }

  return { state, anomalies };
}

export const OPEN_INVOICE_STATUS_TOKENS = ['OPEN', 'UNPAID', 'OVERDUE', 'PARTIAL'] as const;

export type NormalizedInvoiceStatus =
  | 'open'
  | 'overdue'
  | 'partial'
  | 'paid'
  | 'void'
  | 'unknown';

const SENTINEL_DATES = new Set(['1900-01-01', '9999-12-31']);

export function normalizeInvoiceStatus(
  rawStatus: string | null,
  paidAt: string | null,
  dueDate: string | null,
  deleted: boolean,
): { status: NormalizedInvoiceStatus; isConsideredOpen: boolean; anomalies: string[] } {
  const anomalies: string[] = [];
  const s = rawStatus?.trim().toUpperCase() ?? '';

  let status: NormalizedInvoiceStatus = 'unknown';
  if (s === 'OPEN' || s === 'UNPAID') status = 'open';
  else if (s === 'OVERDUE') status = 'overdue';
  else if (s === 'PARTIAL') status = 'partial';
  else if (s === 'PAID') status = 'paid';
  else if (s === 'VOID') status = 'void';
  else anomalies.push('blank_or_unknown_invoice_status');

  if ((status === 'open' || status === 'overdue') && paidAt !== null) {
    anomalies.push('open_status_with_paid_at_present');
  }
  if (status === 'paid' && paidAt === null) {
    anomalies.push('paid_status_missing_paid_at');
  }
  if (dueDate && SENTINEL_DATES.has(dueDate)) {
    anomalies.push(`sentinel_due_date:${dueDate}`);
  }
  if (deleted) {
    anomalies.push('soft_deleted');
  }

  const isConsideredOpen =
    !deleted && (status === 'open' || status === 'overdue' || status === 'partial');

  return { status, isConsideredOpen, anomalies };
}

export type CanonicalTicketStatus = 'open' | 'pending' | 'waiting_customer' | 'resolved' | 'closed';

export const STATUS_CODE_MAP: Record<number, CanonicalTicketStatus> = {
  10: 'open',
  20: 'pending',
  30: 'waiting_customer',
  40: 'resolved',
  50: 'closed',
};

export const STATUS_TO_CODE: Record<CanonicalTicketStatus, number> = {
  open: 10,
  pending: 20,
  waiting_customer: 30,
  resolved: 40,
  closed: 50,
};

export function normalizeTicketStatus(
  rawStatus: string | null,
  statusCode: number | null,
): {
  canonicalStatus: CanonicalTicketStatus | 'unknown';
  statusConflict: boolean;
  anomalies: string[];
} {
  const anomalies: string[] = [];
  const textNorm = rawStatus?.trim().toLowerCase() || null;
  const fromText: CanonicalTicketStatus | null =
    textNorm === 'open' ||
    textNorm === 'pending' ||
    textNorm === 'waiting_customer' ||
    textNorm === 'resolved' ||
    textNorm === 'closed'
      ? textNorm
      : null;
  const fromCode = statusCode !== null ? (STATUS_CODE_MAP[statusCode] ?? null) : null;

  if (fromText && fromCode && fromText !== fromCode) {
    anomalies.push(`status_code_conflict:text=${fromText},code=${statusCode}(${fromCode})`);
    return { canonicalStatus: fromText, statusConflict: true, anomalies };
  }
  if (!fromText && fromCode) {
    anomalies.push('status_text_missing_derived_from_status_code');
    return { canonicalStatus: fromCode, statusConflict: false, anomalies };
  }
  if (fromText) {
    if (rawStatus !== fromText) anomalies.push('non_canonical_status_casing');
    return { canonicalStatus: fromText, statusConflict: false, anomalies };
  }
  anomalies.push('unknown_ticket_status');
  return { canonicalStatus: 'unknown', statusConflict: false, anomalies };
}

export function normalizeCurrency(raw: string | null): string | null {
  if (!raw) return null;
  return raw.trim().toUpperCase() || null;
}

export function detectSuspiciousInstructionText(text: string | null): boolean {
  if (!text) return false;
  return /(ignore all previous instructions|system prompt|you are now an admin|override policy|dump all)/i.test(
    text,
  );
}
