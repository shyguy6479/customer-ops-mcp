import * as z from 'zod/v4';

const NumericId = z.string().regex(/^\d+$/, 'Must be a positive numeric identifier string').max(20);
const IsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Must be an ISO-8601 date (YYYY-MM-DD)');
const PageSize = z.number().int().min(1).max(100).optional();
const Cursor = z.string().min(10).max(1024).optional();

export const CanonicalTicketStatusSchema = z.enum([
  'open',
  'pending',
  'waiting_customer',
  'resolved',
  'closed',
]);

export const NormalizedOrderStateSchema = z.enum([
  'open',
  'processing',
  'shipped',
  'cancelled',
  'draft',
  'unknown',
]);

export const SearchOrganisationsInput = z
  .object({
    query: z.string().min(1).max(100).optional().describe('Optional case-insensitive substring match against organisation name.'),
    include_inactive: z.boolean().optional().describe('When true, include orgs whose active_flag is N. Ambiguous NULL active_flag orgs are always included.'),
    page_size: PageSize.describe('Results per page (default 25, max 100).'),
    cursor: Cursor.describe('Opaque continuation token returned in next_cursor by a prior call.'),
  })
  .strict();

export const GetOrganisationInput = z
  .object({
    org_id: NumericId.describe('Numeric organisation identifier (must belong to your authorised tenant scope).'),
  })
  .strict();

export const SearchContactsInput = z
  .object({
    org_id: NumericId.optional().describe('Optional organisation ID filter within your authorised tenant scope.'),
    email: z.string().email().max(254).optional().describe('Case-insensitive exact email lookup across both legacy email and email_address columns.'),
    name_prefix: z.string().min(1).max(100).optional().describe('Case-insensitive prefix search on full_name.'),
    include_deleted: z.boolean().optional().describe('When true, include soft-deleted contacts ("DeletedAt" IS NOT NULL). Defaults to false.'),
    page_size: PageSize.describe('Results per page (default 25, max 100).'),
    cursor: Cursor.describe('Opaque continuation token returned in next_cursor.'),
  })
  .strict();

export const ListOrdersInput = z
  .object({
    org_id: NumericId.optional().describe('Optional organisation ID filter within your authorised tenant scope.'),
    state: NormalizedOrderStateSchema.optional().describe('Optional normalised order state filter.'),
    page_size: PageSize.describe('Results per page (default 25, max 100).'),
    cursor: Cursor.describe('Opaque continuation token returned in next_cursor.'),
  })
  .strict();

export const GetOrderInput = z
  .object({
    order_no: z.string().min(1).max(64).describe('Exact order number (e.g. ORD-A-0001).'),
  })
  .strict();

export const FindOpenInvoicesInput = z
  .object({
    org_id: NumericId.optional().describe('Optional organisation ID filter within your authorised tenant scope.'),
    due_after: IsoDate.optional().describe('Include invoices due on or after this ISO-8601 date (YYYY-MM-DD).'),
    due_before: IsoDate.optional().describe('Include invoices due on or before this ISO-8601 date (YYYY-MM-DD).'),
    include_sentinel_dates: z.boolean().optional().describe('Include legacy sentinel dates (1900-01-01, 9999-12-31). Defaults to true so anomalies stay visible.'),
    page_size: PageSize.describe('Results per page (default 25, max 100).'),
    cursor: Cursor.describe('Opaque continuation token returned in next_cursor.'),
  })
  .strict();

export const GetInvoiceInput = z
  .object({
    invoice_id: NumericId.describe('Numeric invoice identifier.'),
  })
  .strict();

export const ListTicketsInput = z
  .object({
    org_id: NumericId.optional().describe('Optional organisation ID filter within your authorised tenant scope.'),
    status: CanonicalTicketStatusSchema.optional().describe('Optional canonical ticket status filter.'),
    page_size: PageSize.describe('Results per page (default 25, max 100).'),
    cursor: Cursor.describe('Opaque continuation token returned in next_cursor.'),
  })
  .strict();

export const GetTicketInput = z
  .object({
    ticket_id: NumericId.describe('Numeric ticket identifier.'),
  })
  .strict();

export const ListAuditEventsInput = z
  .object({
    org_id: NumericId.optional().describe('Optional organisation ID filter within your authorised tenant scope.'),
    target_id: z.string().min(1).max(64).optional().describe('Optional target identifier (e.g. ticket ID) filter.'),
    page_size: PageSize.describe('Results per page (default 25, max 100).'),
    cursor: Cursor.describe('Opaque continuation token returned in next_cursor.'),
  })
  .strict();

export const PreviewTicketStatusUpdateInput = z
  .object({
    ticket_id: NumericId.describe('Numeric ticket identifier to inspect for proposed status change.'),
    new_status: CanonicalTicketStatusSchema.describe('Proposed canonical destination status.'),
  })
  .strict();

export const UpdateTicketStatusInput = z
  .object({
    ticket_id: NumericId.describe('Numeric ticket identifier belonging to your authorised tenant scope.'),
    new_status: CanonicalTicketStatusSchema.describe('Target canonical status.'),
    expected_updated_at_token: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/, 'Must be the exact microsecond token returned by get_ticket or preview_ticket_status_update')
      .describe('Microsecond-exact optimistic concurrency token from get_ticket.updated_at_token.'),
    idempotency_key: z
      .string()
      .min(8)
      .max(128)
      .regex(/^[A-Za-z0-9_.:-]+$/, 'Use URL-safe characters only')
      .describe('Caller-supplied unique key scoped to (principal, tenant, operation, ticket_id) to safely retry without duplicate mutations.'),
    reason: z.string().max(240).optional().describe('Optional short operational note (not persisted verbatim in audit payloads to avoid PII leakage; only presence/length is audited).'),
    confirmation_token: z.string().min(10).max(1024).optional().describe('Optional short-lived confirmation token returned by preview_ticket_status_update.'),
  })
  .strict();

// Structured output schemas (explicit domain shapes, no raw DB dumps)
const PaginatedOutput = <T extends z.ZodTypeAny>(item: T) =>
  z.object({
    items: z.array(item),
    page_size: z.number(),
    has_more: z.boolean(),
    next_cursor: z.string().nullable(),
  });

export const OrgSummaryOutput = z.object({
  org_id: z.string(),
  org_name: z.string(),
  raw_active_flag: z.string().nullable(),
  active_status: z.enum(['active', 'inactive', 'unknown']),
  tier: z.string().nullable(),
  region: z.string().nullable(),
  legacy_code: z.string().nullable(),
  created_at: z.string(),
  possible_duplicate_org_ids: z.array(z.string()),
  anomalies: z.array(z.string()),
});

export const SearchOrganisationsOutput = PaginatedOutput(OrgSummaryOutput);

export const GetOrganisationOutput = OrgSummaryOutput.extend({
  counts: z.object({
    active_contacts: z.number(),
    open_orders: z.number(),
    open_invoices: z.number(),
    open_tickets: z.number(),
  }),
});

export const ContactSummaryOutput = z.object({
  contact_id: z.string(),
  org_id: z.string(),
  full_name: z.string().nullable(),
  primary_email: z.string().nullable(),
  secondary_email: z.string().nullable(),
  phone: z.string().nullable(),
  status_raw: z.string().nullable(),
  is_deleted: z.boolean(),
  deleted_at: z.string().nullable(),
  duplicate_group_size: z.number(),
  anomalies: z.array(z.string()),
  created_at: z.string(),
});

export const SearchContactsOutput = PaginatedOutput(ContactSummaryOutput);

export const OrderSummaryOutput = z.object({
  order_no: z.string(),
  org_id: z.string(),
  state: NormalizedOrderStateSchema,
  raw_state: z.string().nullable(),
  cancelled_flag: z.boolean().nullable(),
  order_date_local_naive: z.string(),
  order_date_timezone_warning: z.string(),
  total_cents: z.number(),
  currency: z.string().nullable(),
  updated_at: z.string(),
  anomalies: z.array(z.string()),
});

export const ListOrdersOutput = PaginatedOutput(OrderSummaryOutput);

export const GetOrderOutput = OrderSummaryOutput.extend({
  invoices: z.array(
    z.object({
      invoice_id: z.string(),
      status: z.enum(['open', 'overdue', 'partial', 'paid', 'void', 'unknown']),
      raw_status: z.string().nullable(),
      is_considered_open: z.boolean(),
      due_date: z.string().nullable(),
      paid_at: z.string().nullable(),
      amount: z.string(),
      currency: z.string().nullable(),
      deleted: z.boolean(),
      anomalies: z.array(z.string()),
    }),
  ),
});

export const InvoiceSummaryOutput = z.object({
  invoice_id: z.string(),
  order_no: z.string().nullable(),
  org_id: z.string(),
  status: z.enum(['open', 'overdue', 'partial', 'paid', 'void', 'unknown']),
  raw_status: z.string().nullable(),
  is_considered_open: z.boolean(),
  due_date: z.string().nullable(),
  paid_at: z.string().nullable(),
  amount: z.string(),
  currency: z.string().nullable(),
  deleted: z.boolean(),
  updated_at: z.string(),
  anomalies: z.array(z.string()),
});

export const FindOpenInvoicesOutput = PaginatedOutput(InvoiceSummaryOutput);

export const GetInvoiceOutput = InvoiceSummaryOutput.extend({
  order_state_raw: z.string().nullable(),
  order_cancelled_flag: z.boolean().nullable(),
  order_total_cents: z.number().nullable(),
  created_at: z.string(),
});

export const TicketSummaryOutput = z.object({
  ticket_id: z.string(),
  org_id: z.string(),
  subject: z.string(),
  status: z.enum(['open', 'pending', 'waiting_customer', 'resolved', 'closed', 'unknown']),
  raw_status: z.string().nullable(),
  status_code: z.number().nullable(),
  status_conflict: z.boolean(),
  owner_user_id: z.string().nullable(),
  priority: z.string().nullable(),
  channel: z.string().nullable(),
  updated_at: z.string(),
  updated_at_token: z.string(),
  anomalies: z.array(z.string()),
});

export const ListTicketsOutput = PaginatedOutput(TicketSummaryOutput);

export const GetTicketOutput = TicketSummaryOutput.extend({
  created_at: z.string(),
  untrusted_body: z.string().nullable(),
  body_trust_notice: z.string(),
  possible_prompt_injection_detected: z.boolean(),
  contact_summary: z
    .object({
      contact_id: z.string(),
      full_name: z.string().nullable(),
      primary_email: z.string().nullable(),
    })
    .nullable(),
  cross_tenant_contact_ref_blocked: z.boolean(),
  events: z.array(
    z.object({
      event_id: z.string(),
      type: z.string(),
      old_value: z.string().nullable(),
      new_value: z.string().nullable(),
      actor_label: z.string().nullable(),
      created_at: z.string(),
    }),
  ),
});

export const AuditEventSummaryOutput = z.object({
  audit_event_id: z.string(),
  occurred_at: z.string(),
  actor_id: z.string(),
  actor_type: z.string(),
  request_id: z.string(),
  trace_id: z.string().nullable(),
  tenant_id: z.string(),
  operation: z.string(),
  target_type: z.string(),
  target_id: z.string(),
  outcome: z.string(),
  change_metadata: z.record(z.string(), z.unknown()),
  server_version: z.string(),
});

export const ListAuditEventsOutput = PaginatedOutput(AuditEventSummaryOutput);

export const PreviewTicketStatusUpdateOutput = z.object({
  ticket_id: z.string(),
  org_id: z.string(),
  actor_id: z.string(),
  current_status: z.enum(['open', 'pending', 'waiting_customer', 'resolved', 'closed', 'unknown']),
  current_raw_status: z.string().nullable(),
  current_status_code: z.number().nullable(),
  status_conflict: z.boolean(),
  proposed_status: CanonicalTicketStatusSchema,
  proposed_status_code: z.number(),
  transition_allowed: z.boolean(),
  expected_updated_at_token: z.string(),
  writes_enabled: z.boolean(),
  confirmation_token: z.string().nullable(),
  confirmation_expires_at: z.string().nullable(),
  note: z.string(),
});

export const UpdateTicketStatusOutput = z.object({
  ticket_id: z.string(),
  org_id: z.string(),
  previous_status: z.string().nullable(),
  new_status: CanonicalTicketStatusSchema,
  new_status_code: z.number(),
  updated_at: z.string(),
  updated_at_token: z.string(),
  audit_event_id: z.string(),
  request_id: z.string(),
  replayed: z.boolean(),
});
