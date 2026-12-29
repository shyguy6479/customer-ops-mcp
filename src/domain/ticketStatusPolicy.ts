import type { CanonicalTicketStatus } from './normalizers.js';

/**
 * Explicit server-enforced ticket status transition matrix.
 * NOTE: Verify with the customer support lead during handoff — these transitions
 * represent conservative operational defaults derived from the discovered statuses.
 */
export const ALLOWED_TICKET_TRANSITIONS: Readonly<
  Record<CanonicalTicketStatus | 'unknown', readonly CanonicalTicketStatus[]>
> = {
  open: ['pending', 'waiting_customer', 'resolved', 'closed'],
  pending: ['open', 'waiting_customer', 'resolved', 'closed'],
  waiting_customer: ['open', 'pending', 'resolved', 'closed'],
  resolved: ['open', 'closed'],
  closed: ['open'], // explicit reopen allowed; direct closed->pending blocked
  unknown: ['open', 'pending', 'waiting_customer', 'resolved', 'closed'],
};

export function isTransitionAllowed(
  from: CanonicalTicketStatus | 'unknown',
  to: CanonicalTicketStatus,
): boolean {
  if (from === to) return false;
  return ALLOWED_TICKET_TRANSITIONS[from].includes(to);
}

export const CONFORMANCE_NOTE =
  'Confirm with customer whether closed tickets may reopen via MCP and whether conflict-state tickets require manual triage before automated updates.';
