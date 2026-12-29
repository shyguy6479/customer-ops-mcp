# Tool-Surface Design

This document maps the messy physical PostgreSQL schema observed in `docs/schema-discovery.md` to the 12 curated, domain-oriented MCP tools exposed by `src/mcp/server.ts`.

## Design Rules

- Zero arbitrary SQL tools (`execute_sql`, `query_table`, `select_rows`, `generic_search`, `update_record`).
- Every tool has a strict Zod v4 `.strict()` input schema rejecting unknown arguments (including forged `actor_id` / `tenant_id`).
- Every tool emits structured JSON matching an explicit Zod v4 `outputSchema`.
- Every tool docstring contains all 8 mandatory sections (`WHEN TO CALL`, `WHEN NOT TO CALL`, `WHY THIS TOOL EXISTS`, `EXPECTED INPUTS`, `EXPECTED OUTPUT`, `SIDE EFFECTS`, `PERMISSION REQUIREMENTS`, `EXAMPLES`).
- Every collection tool paginates with HMAC-SHA256-bound opaque cursors (`page_size` default `25`, hard max `100`).
- MCP annotations (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) are UX hints only — never security enforcement.

## Tool Matrix

| Tool | Mode | Permission | Source Relations & Join Evidence | Tenant Boundary | PII / Sensitivity | Default Sort | Pagination | Error Semantics |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| `search_organisations` | READ | `orgs:read` | `public.org` | `o."orgid" = ANY(allowedOrgIds)` | Low (`meta` whitelisted to `tier`, `region`, `legacy_code`; drops `billing_contact`) | `orgid ASC` | Keyset cursor | `FORBIDDEN`, `INVALID_ARGUMENT`, `TIMEOUT` |
| `get_organisation` | READ | `orgs:read` | `public.org` + counts across `customer_contacts`, `orders_legacy`, `invoice`, `tickets` | Verified `org_id` in `allowedOrgIds` | Low | Single row | N/A | `FORBIDDEN`, `NOT_FOUND`, `TIMEOUT` |
| `search_contacts` | READ | `contacts:read` | `public.customer_contacts` | `c.org_ref = ANY(allowedOrgIds)` (undeclared FK, 97.0% match; orphans excluded) | Medium (`email`, `phone`, `full_name` returned; `tax_id_last4`, `ssn_hash`, `notes` excluded by SQL + DB grant) | `contact_id ASC` | Keyset cursor | `FORBIDDEN`, `INVALID_ARGUMENT`, `TIMEOUT` |
| `list_orders` | READ | `orders:read` | `public.orders_legacy` | `o.org_id = ANY(allowedOrgIds)` (NEVER `customer` — 18.8% misleading overlap!) | Low (`internal_cost_cents` excluded by SQL + DB grant) | `order_date DESC, order_no DESC` | Keyset cursor | `FORBIDDEN`, `INVALID_ARGUMENT`, `TIMEOUT` |
| `get_order` | READ | `orders:read` | `public.orders_legacy` + `public.invoice` (via `order_no`, 97.5% match) | `o.org_id = ANY(allowedOrgIds)` | Low (`internal_cost_cents`, `payment_token_last4` excluded) | Invoices: `due_dt ASC, id ASC` | Bounded (`LIMIT 100` invoices) | `NOT_FOUND`, `FORBIDDEN`, `TIMEOUT` |
| `find_open_invoices` | READ | `invoices:read` | `public.invoice` JOIN `public.orders_legacy` ON `order_no` | `o.org_id = ANY(allowedOrgIds)` (orphan invoices excluded) | Low (`payment_token_last4` excluded) | `COALESCE(due_dt,'9999-12-31') ASC, id ASC` | Keyset cursor | `FORBIDDEN`, `INVALID_ARGUMENT`, `TIMEOUT` |
| `get_invoice` | READ | `invoices:read` | `public.invoice` JOIN `public.orders_legacy` ON `order_no` | `o.org_id = ANY(allowedOrgIds)` | Low | Single row | N/A | `NOT_FOUND`, `FORBIDDEN`, `TIMEOUT` |
| `list_tickets` | READ | `tickets:read` | `public.tickets` | `t.account_id = ANY(allowedOrgIds)` (NEVER `customer_ref` — 22.6% misleading overlap!) | Low (no `body` in list view) | `updated_at DESC, ticketid DESC` | Keyset cursor | `FORBIDDEN`, `INVALID_ARGUMENT`, `TIMEOUT` |
| `get_ticket` | READ | `tickets:read` | `public.tickets`, `public.ticket_events` (declared FK), conditional `public.customer_contacts` | `t.account_id = ANY(allowedOrgIds)`; contact joined ONLY if `c.org_ref = t.account_id` | Medium (`untrusted_body` flagged as untrusted data + prompt-injection heuristic) | Events: `created DESC, event_id DESC` | Bounded (`LIMIT 100` events) | `NOT_FOUND`, `FORBIDDEN`, `TIMEOUT` |
| `list_audit_events` | READ | `audit:read` | `integration_mcp.audit_event` | `a.tenant_id = ANY(allowedOrgIds)` | Low (redacted change metadata only) | `occurred_at DESC, audit_event_id DESC` | Keyset cursor | `FORBIDDEN`, `INVALID_ARGUMENT`, `TIMEOUT` |
| `preview_ticket_status_update` | READ | `tickets:read` | `public.tickets` | `t.account_id = ANY(allowedOrgIds)` | Low | Single row | N/A | `NOT_FOUND`, `FORBIDDEN`, `TIMEOUT` |
| `update_ticket_status` | WRITE | `tickets:write_status` + `MCP_WRITES_ENABLED=true` | `public.tickets` (`FOR UPDATE` + `UPDATE`), `public.ticket_events` (`INSERT`), `integration_mcp.audit_event` (`INSERT`), `integration_mcp.idempotency_key` (`INSERT`) | `t.account_id = ANY(allowedOrgIds)` (non-enumerating `NOT_FOUND` on cross-tenant) | Low (verbatim `reason` NOT stored in audit) | N/A | N/A | `WRITE_DISABLED`, `FORBIDDEN`, `NOT_FOUND`, `STALE_VERSION`, `CONFLICT`, `INVALID_ARGUMENT`, `TIMEOUT` |

## Ambiguities & Conservative Defaults

- **`org.active_flag IS NULL`**: kept visible when `include_inactive=false` with `active_status='unknown'` until customer confirms meaning.
- **Dual email columns (`email_address` / `email`)**: both inspected on search; disagreement surfaces `secondary_email` and `dual_email_columns_disagree`.
- **Naive `orders_legacy.order_date`**: returned as `order_date_local_naive` with explicit warning rather than fabricating a UTC `Z` suffix.
- **Order `state` vs `cancelled`, Invoice `invoice_status` vs `paid_at`, Ticket `status` vs `status_code`**: conflicts are flagged explicitly in `anomalies` / `status_conflict`.
- **Sentinel dates (`1900-01-01`, `9999-12-31`)**: kept visible by default with anomaly tags so billing teams do not silently drop receivables.
- **Trigger `trg_tickets_touch_updated_at`**: `updated_at_token` is formatted in PostgreSQL with full microsecond precision (`YYYY-MM-DD"T"HH24:MI:SS.US"Z"`) to prevent JavaScript millisecond truncation false conflicts.
