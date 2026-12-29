# Schema Discovery Report

> Generated: `2026-12-29T14:15:47.633Z`
> Generated against whatever DATABASE_READ_URL was configured. When run against demo/postgres, these facts describe the LOCAL DEVELOPMENT/DEMO FIXTURE ONLY — production semantics MUST be re-verified against the real customer schema.

## A. Observed Facts

### Connection & Session Verification

- **Database:** `customer_ops_demo`
- **current_user / session_user:** `mcp_read_role` / `mcp_read_role`
- **PostgreSQL version:** PostgreSQL 17.12 on x86_64-pc-linux-musl, compiled by gcc (Alpine 15.2.0) 15.2.0, 64-bit
- **transaction_read_only:** `on`
- **search_path:** `pg_catalog`
- **Role attributes:** `rolsuper=false`, `rolcreatedb=false`, `rolcreaterole=false`, `rolreplication=false`, `rolbypassrls=false`
- **Inherited role memberships:** none

### Schemas

| Schema | Owner | Role USAGE | Role CREATE | PUBLIC USAGE | PUBLIC CREATE |
| --- | --- | --- | --- | --- | --- |
| `integration_mcp` | `integration_owner` | true | false | false | false |
| `public` | `pg_database_owner` | true | false | true | false |

### Relations

| Relation | Kind | Owner | Est. Rows | RLS Enabled | RLS Forced | Role Privs |
| --- | --- | --- | ---: | --- | --- | --- |
| `integration_mcp.audit_event` | table | `integration_owner` | 0 | false | false | `SEL` |
| `integration_mcp.idempotency_key` | table | `integration_owner` | 0 | false | false | `col-level/none` |
| `public.customer_contacts` | table | `postgres` | 0 | false | false | `col-level/none` |
| `public.invoice` | table | `postgres` | 0 | false | false | `col-level/none` |
| `public.orders_legacy` | table | `postgres` | 0 | false | false | `col-level/none` |
| `public.org` | table | `postgres` | 0 | false | false | `col-level/none` |
| `public.ticket_events` | table | `postgres` | 0 | false | false | `col-level/none` |
| `public.tickets` | table | `postgres` | 0 | false | false | `col-level/none` |
| `public.v_order_summary` | view | `postgres` | 0 | false | false | `SEL` |

#### `integration_mcp.audit_event` (table)

| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `audit_event_id` | `uuid` | true | true | low | nulls=0/0 |
| 2 | `occurred_at` | `timestamp with time zone` | true | true | low | nulls=0/0 |
| 3 | `actor_id` | `text` | true | true | low | nulls=0/0 |
| 4 | `actor_type` | `text` | true | true | low | nulls=0/0 |
| 5 | `request_id` | `text` | true | true | low | nulls=0/0 |
| 6 | `trace_id` | `text` | false | true | low | nulls=0/0 |
| 7 | `tenant_id` | `text` | true | true | low | nulls=0/0 |
| 8 | `operation` | `text` | true | true | low | nulls=0/0 |
| 9 | `target_type` | `text` | true | true | low | nulls=0/0 |
| 10 | `target_id` | `text` | true | true | low | nulls=0/0 |
| 11 | `outcome` | `text` | true | true | low | nulls=0/0 |
| 12 | `idempotency_key_hash` | `text` | false | true | low | nulls=0/0 |
| 13 | `change_metadata` | `jsonb` | true | true | low | nulls=0/0 |
| 14 | `server_version` | `text` | true | true | low | nulls=0/0 |

Constraints: `audit_event_outcome_check` (CHECK: `CHECK (outcome = 'success'::text)`); `audit_event_pkey` (PRIMARY KEY: `PRIMARY KEY (audit_event_id)`)

#### `integration_mcp.idempotency_key` (table)

| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `principal_id` | `text` | true | false | low | sampling blocked by column privilege |
| 2 | `tenant_scope_hash` | `text` | true | false | low | sampling blocked by column privilege |
| 3 | `operation` | `text` | true | false | low | sampling blocked by column privilege |
| 4 | `target_id` | `text` | true | false | low | sampling blocked by column privilege |
| 5 | `idempotency_key` | `text` | true | false | low | sampling blocked by column privilege |
| 6 | `request_hash` | `text` | true | false | low | sampling blocked by column privilege |
| 7 | `response_json` | `jsonb` | true | false | low | sampling blocked by column privilege |
| 8 | `audit_event_id` | `uuid` | true | false | low | sampling blocked by column privilege |
| 9 | `created_at` | `timestamp with time zone` | true | false | low | sampling blocked by column privilege |

Constraints: `idempotency_key_audit_event_id_fkey` (FOREIGN KEY: `FOREIGN KEY (audit_event_id) REFERENCES integration_mcp.audit_event(audit_event_id)`); `idempotency_key_pkey` (PRIMARY KEY: `PRIMARY KEY (principal_id, tenant_scope_hash, operation, target_id, idempotency_key)`)

#### `public.customer_contacts` (table)

| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `contact_id` | `uuid` | true | true | low | nulls=0/34 |
| 2 | `org_ref` | `bigint` | false | true | low | nulls=1/34 |
| 3 | `email_address` | `text` | false | true | medium | nulls=6/34 |
| 4 | `email` | `text` | false | true | medium | nulls=25/34 |
| 5 | `full_name` | `text` | false | true | medium | nulls=1/34; empty=1 |
| 6 | `phone` | `text` | false | true | medium | nulls=1/34 |
| 7 | `tax_id_last4` | `text` | false | false | high | sampling blocked by column privilege |
| 8 | `ssn_hash` | `text` | false | false | high | sampling blocked by column privilege |
| 9 | `notes` | `text` | false | false | medium | sampling blocked by column privilege |
| 10 | `DeletedAt` | `timestamp with time zone` | false | true | low | mixed-case; nulls=33/34 |
| 11 | `status_txt` | `text` | false | true | low | nulls=2/34; empty=1; vals=active:26, ACTIVE:3, <NULL>:2, inactive:2, :1 |
| 12 | `created_at` | `timestamp with time zone` | true | true | low | nulls=0/34 |

Constraints: `customer_contacts_pkey` (PRIMARY KEY: `PRIMARY KEY (contact_id)`)

#### `public.invoice` (table)

| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `id` | `bigint` | true | true | low | nulls=0/40 |
| 2 | `order_no` | `text` | false | true | low | nulls=0/40 |
| 3 | `invoice_status` | `text` | false | true | low | nulls=1/40; empty=1; vals=OPEN:11, PAID:9, unpaid:9, open:3, OVERDUE:2, VOID:2, :1, <NULL>:1 |
| 4 | `paid_at` | `timestamp with time zone` | false | true | low | nulls=29/40 |
| 5 | `due_dt` | `date` | false | true | low | nulls=0/40; sentinels=[1900-01-01,9999-12-31] |
| 6 | `amount` | `numeric(12,2)` | true | true | low | nulls=0/40 |
| 7 | `currency` | `character(3)` | false | true | low | nulls=0/40; vals=USD:35, EUR:5 |
| 8 | `deleted` | `boolean` | true | true | low | nulls=0/40; vals=false:37, true:3 |
| 9 | `payment_token_last4` | `text` | false | false | high | sampling blocked by column privilege |
| 10 | `created_at` | `timestamp with time zone` | true | true | low | nulls=0/40 |
| 11 | `updated_at` | `timestamp with time zone` | true | true | low | nulls=0/40 |

Constraints: `invoice_pkey` (PRIMARY KEY: `PRIMARY KEY (id)`)

#### `public.orders_legacy` (table)

| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `order_no` | `text` | true | true | low | nulls=0/32 |
| 2 | `customer` | `bigint` | false | true | low | nulls=0/32 |
| 3 | `org_id` | `bigint` | false | true | low | nulls=1/32 |
| 4 | `state` | `character varying(40)` | false | true | low | nulls=1/32; empty=1; vals=OPEN:11, PROCESSING:8, SHIPPED:7, CANCELLED:2, :1, <NULL>:1, cancelled:1, open:1 |
| 5 | `order_date` | `timestamp without time zone` | true | true | low | nulls=0/32 |
| 6 | `cancelled` | `boolean` | false | true | low | nulls=2/32; vals=false:28, <NULL>:2, true:2 |
| 7 | `total_cents` | `integer` | true | true | low | nulls=0/32 |
| 8 | `currency` | `character(3)` | true | true | low | nulls=0/32; vals=USD:22, usd:6, EUR:4 |
| 9 | `internal_cost_cents` | `integer` | false | false | high | sampling blocked by column privilege |
| 10 | `updated_at` | `timestamp with time zone` | true | true | low | nulls=0/32 |

Constraints: `orders_legacy_pkey` (PRIMARY KEY: `PRIMARY KEY (order_no)`)

#### `public.org` (table)

| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `orgid` | `bigint` | true | true | low | nulls=0/6 |
| 2 | `OrgName` | `text` | true | true | low | mixed-case; nulls=0/6 |
| 3 | `active_flag` | `character(1)` | false | true | low | nulls=1/6; vals=Y:4, <NULL>:1, N:1 |
| 4 | `meta` | `jsonb` | false | true | low | nulls=0/6; jsonb_keys=[billing_contact,churned_reason,legacy_code,region,tier] |
| 5 | `created` | `timestamp with time zone` | true | true | low | nulls=0/6 |

Constraints: `org_pkey` (PRIMARY KEY: `PRIMARY KEY (orgid)`)

#### `public.ticket_events` (table)

| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `event_id` | `bigint` | true | true | low | nulls=0/40 |
| 2 | `ticket_id` | `bigint` | true | true | low | nulls=0/40 |
| 3 | `type` | `text` | true | true | low | nulls=0/40; vals=status_change:14, assignment:13, comment:13 |
| 4 | `old_value` | `text` | false | true | low | nulls=26/40 |
| 5 | `new_value` | `text` | false | true | low | nulls=0/40 |
| 6 | `actor_label` | `text` | false | true | low | nulls=0/40 |
| 7 | `created` | `timestamp with time zone` | true | true | low | nulls=0/40 |

Constraints: `ticket_events_ticket_id_fkey` (FOREIGN KEY: `FOREIGN KEY (ticket_id) REFERENCES public.tickets(ticketid)`); `ticket_events_pkey` (PRIMARY KEY: `PRIMARY KEY (event_id)`)

#### `public.tickets` (table)

| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `ticketid` | `bigint` | true | true | low | nulls=0/31 |
| 2 | `account_id` | `bigint` | true | true | low | nulls=0/31 |
| 3 | `contact` | `uuid` | false | true | low | nulls=0/31 |
| 4 | `customer_ref` | `bigint` | false | true | low | nulls=0/31 |
| 5 | `subject` | `text` | true | true | low | nulls=0/31 |
| 6 | `status` | `text` | false | true | low | nulls=1/31; vals=open:8, pending:7, waiting_customer:7, resolved:6, <NULL>:1, OPEN:1, closed:1 |
| 7 | `status_code` | `integer` | false | true | low | nulls=0/31; vals=10:9, 20:7, 30:7, 40:6, 50:2 |
| 8 | `owner_user_id` | `bigint` | false | true | low | nulls=10/31 |
| 9 | `body` | `text` | false | true | medium | nulls=0/31 |
| 10 | `meta` | `jsonb` | false | true | low | nulls=0/31; jsonb_keys=[channel,priority,tags] |
| 11 | `created_at` | `timestamp with time zone` | true | true | low | nulls=0/31 |
| 12 | `updated_at` | `timestamp with time zone` | true | true | low | nulls=0/31 |

Constraints: `tickets_pkey` (PRIMARY KEY: `PRIMARY KEY (ticketid)`)

Triggers: `trg_tickets_touch_updated_at` (`CREATE TRIGGER trg_tickets_touch_updated_at BEFORE UPDATE ON public.tickets FOR EACH ROW EXECUTE FUNCTION public.fn_tickets_touch_updated_at()`)

#### `public.v_order_summary` (view)

| # | Column | Type | Not Null | SELECT | Sensitivity | Sample Notes |
| ---: | --- | --- | --- | --- | --- | --- |
| 1 | `order_no` | `text` | false | true | low | nulls=0/32 |
| 2 | `org_id` | `bigint` | false | true | low | nulls=1/32 |
| 3 | `state` | `character varying(40)` | false | true | low | nulls=1/32; empty=1; vals=OPEN:11, PROCESSING:8, SHIPPED:7, CANCELLED:2, :1, <NULL>:1, cancelled:1, open:1 |
| 4 | `order_date` | `timestamp without time zone` | false | true | low | nulls=0/32 |
| 5 | `total_cents` | `integer` | false | true | low | nulls=0/32 |
| 6 | `currency` | `character(3)` | false | true | low | nulls=0/32; vals=USD:22, usd:6, EUR:4 |
| 7 | `invoice_count` | `bigint` | false | true | low | nulls=0/32 |

### Relationships (Declared & Probed)

| From | To | Confidence | Match Rate (Sample) | Evidence / Caveat |
| --- | --- | --- | --- | --- |
| `integration_mcp.idempotency_key.audit_event_id` | `integration_mcp.audit_event.audit_event_id` | `declared` | 100.0% | Declared FOREIGN KEY constraint "idempotency_key_audit_event_id_fkey" in pg_constraint. Declared FK enforces referential integrity in PostgreSQL. |
| `public.ticket_events.ticket_id` | `public.tickets.ticketid` | `declared` | 100.0% | Declared FOREIGN KEY constraint "ticket_events_ticket_id_fkey" in pg_constraint. Declared FK enforces referential integrity in PostgreSQL. |
| `public.customer_contacts.org_ref` | `public.org.orgid` | `high` | 97.0% | 32/33 (97.0%) non-null sampled values match public.org.orgid; 1 orphan/unmatched values in sample. No declared FOREIGN KEY exists. Treat as a strong inference pending customer confirmation and handle orphan rows explicitly. |
| `public.invoice.order_no` | `public.orders_legacy.order_no` | `high` | 97.5% | 39/40 (97.5%) non-null sampled values match public.orders_legacy.order_no; 1 orphan/unmatched values in sample. No declared FOREIGN KEY exists. Treat as a strong inference pending customer confirmation and handle orphan rows explicitly. |
| `public.orders_legacy.customer` | `public.org.orgid` | `low_or_misleading` | 18.8% | 6/32 (18.8%) non-null sampled values match public.org.orgid; 26 orphan/unmatched values in sample. LOW match rate! Column name appears misleading/coincidental (do NOT join or scope tenant isolation on this column). |
| `public.orders_legacy.org_id` | `public.org.orgid` | `high` | 100.0% | 31/31 (100.0%) non-null sampled values match public.org.orgid; 0 orphan/unmatched values in sample. No declared FOREIGN KEY exists. Treat as a strong inference pending customer confirmation and handle orphan rows explicitly. |
| `public.tickets.account_id` | `public.org.orgid` | `high` | 100.0% | 31/31 (100.0%) non-null sampled values match public.org.orgid; 0 orphan/unmatched values in sample. No declared FOREIGN KEY exists. Treat as a strong inference pending customer confirmation and handle orphan rows explicitly. |
| `public.tickets.contact` | `public.customer_contacts.contact_id` | `high` | 100.0% | 31/31 (100.0%) non-null sampled values match public.customer_contacts.contact_id; 0 orphan/unmatched values in sample. No declared FOREIGN KEY exists. Treat as a strong inference pending customer confirmation and handle orphan rows explicitly. |
| `public.tickets.customer_ref` | `public.org.orgid` | `low_or_misleading` | 22.6% | 7/31 (22.6%) non-null sampled values match public.org.orgid; 24 orphan/unmatched values in sample. LOW match rate! Column name appears misleading/coincidental (do NOT join or scope tenant isolation on this column). |

> Note on catalog visibility: `pg_constraint` and `information_schema` reflect objects visible to `current_user`. Absence of a visible FK does not prove no logical relationship exists; verify against DBA DDL dumps.

## B. Strong Inferences

- **public.org."orgid" is the primary customer/tenant organisation identifier.** *(confidence: high)* — Evidence: High match rates from public.customer_contacts.org_ref, public.orders_legacy.org_id, and public.tickets.account_id to public.org."orgid".
- **public.tickets.status_code maps 10=open, 20=pending, 30=waiting_customer, 40=resolved, 50=closed.** *(confidence: high)* — Evidence: Co-occurrence observed across nearly all sampled tickets (with 1 deliberate conflict and 1 NULL text status carrying code 10).
- **public.orders_legacy.customer and public.tickets.customer_ref are NOT foreign keys to public.org."orgid".** *(confidence: high)* — Evidence: Low overlap rates in bounded overlap probes; observed values overlap coincidental orgid numbers (e.g. 1001, 1002) while pointing to different org_id/account_id rows.
- **public.invoice.deleted = true indicates soft-deleted invoices; public.customer_contacts."DeletedAt" IS NOT NULL indicates soft-deleted contacts.** *(confidence: high)* — Evidence: Observed legacy view v_order_summary explicitly filters i.deleted = false; non-null "DeletedAt" co-occurs with inactive duplicate contact.

## C. Unresolved Questions / Hypotheses

- [ ] Which orgid values belong to the same legal customer/tenant group (e.g. are 1001 and 1003 duplicates to merge, or separate tenant boundaries)?
- [ ] What timezone are naive public.orders_legacy.order_date timestamps recorded in (UTC vs billing org local timezone)?
- [ ] When public.org.active_flag is NULL (e.g. org 1005), should the org be treated as active, inactive, or unknown?
- [ ] When public.orders_legacy.state disagrees with cancelled (or invoice_status disagrees with paid_at, or tickets.status disagrees with status_code), which column is authoritative?
- [ ] When both public.customer_contacts.email_address and email are populated with different values, which is authoritative?
- [ ] Should internal billing/ERP codes (orders_legacy.customer, tickets.customer_ref) be hidden or mapped via an external ERP lookup table?
- [ ] What does public.tickets.owner_user_id reference? No users/agents table is present in the accessible schemas.
- [ ] Are sentinel dates 1900-01-01 and 9999-12-31 in public.invoice.due_dt representing "unknown" and "no due date"?
- [ ] Is public.legacy_recalc_ticket_priority(bigint) still used by any upstream system or safe to leave revoked?

## D. Security & Tenant Observations

- **Row-Level Security (RLS):** Currently `false` on all discovered `public` relations. Tenant isolation therefore MUST be enforced via centralized, server-derived tenant predicates in every query (see `src/security/tenant.ts`) plus least-privilege roles. Opt-in RLS policy templates are provided in `ops/postgres/least-privilege-example.sql`.
- **Column-Level Privilege Exclusions:** Columns without `SELECT` grant to `mcp_read_role`: `integration_mcp.idempotency_key.principal_id`, `integration_mcp.idempotency_key.tenant_scope_hash`, `integration_mcp.idempotency_key.operation`, `integration_mcp.idempotency_key.target_id`, `integration_mcp.idempotency_key.idempotency_key`, `integration_mcp.idempotency_key.request_hash`, `integration_mcp.idempotency_key.response_json`, `integration_mcp.idempotency_key.audit_event_id`, `integration_mcp.idempotency_key.created_at`, `public.customer_contacts.tax_id_last4`, `public.customer_contacts.ssn_hash`, `public.customer_contacts.notes`, `public.invoice.payment_token_last4`, `public.orders_legacy.internal_cost_cents`.
- **Functions / SECURITY DEFINER:**
  - `public.fn_tickets_touch_updated_at()`: `security_definer=false`, `public_execute=true`, `current_user_execute=true`, `config=["search_path=pg_catalog, public"]`
  - `public.legacy_recalc_ticket_priority(p_ticket_id bigint)`: `security_definer=true`, `public_execute=false`, `current_user_execute=false`, `config=["search_path=pg_catalog, public"]`
- **Trigger Side Effects:** `public.tickets` has trigger `trg_tickets_touch_updated_at` (`BEFORE UPDATE`), which overwrites `updated_at := clock_timestamp()`. Concurrency control must account for this exact microsecond timestamp mutation.
- **Misleading Tenant-Lookalike Columns:** `public.orders_legacy.customer` and `public.tickets.customer_ref` MUST NOT be used for tenant scoping.

## E. Data-Quality Observations

- **dual_email_columns** (`public.customer_contacts`, bounded sample): Sample: 25 rows populate only email_address, 6 only email, 3 both (2 disagree after lowercasing).
- **soft_delete_and_nulls** (`public.customer_contacts`, bounded sample): Sample: 1 rows have non-null quoted "DeletedAt"; 1 empty-string full_name vs 1 NULL full_name.
- **duplicate_contacts** (`public.customer_contacts`, bounded sample): Sample: 1 duplicate (org_ref, lower(email)) group(s) among active contacts.
- **duplicate_organisations_punctuation** (`public.org`, bounded sample): Sample: 3 group(s) of organisations share the same punctuation-stripped lowercase "OrgName".
- **conflicting_order_state** (`public.orders_legacy`, bounded sample): Sample: 2 row(s) with state='CANCELLED' & cancelled IS NULL; 1 row(s) with state='OPEN' & cancelled=true; 1 row(s) with NULL org_id.
- **timezone_ambiguity** (`public.orders_legacy`, schema metadata): Column order_date is "timestamp without time zone" while updated_at is "timestamptz". Timezone convention requires customer confirmation.
- **conflicting_invoice_status** (`public.invoice`, bounded sample): Sample: 2 OPEN/UNPAID/OVERDUE row(s) with non-null paid_at; 1 PAID row(s) missing paid_at; 3 deleted=true; 2 sentinel due_dt value(s) (1900-01-01 / 9999-12-31).
- **conflicting_ticket_status** (`public.tickets`, bounded sample): Sample: 1 row(s) where status text disagrees with status_code; 1 row(s) with NULL status text but non-null status_code.
- **cross_tenant_reference_anomaly** (`public.tickets`, bounded sample): Sample: 1 ticket(s) reference a contact_id whose customer_contacts.org_ref differs from tickets.account_id. Never join contact PII without verifying org_ref matches the caller's authorised tenant scope.
- **untrusted_free_text_prompt_injection_risk** (`public.tickets`, bounded sample): Sample: 1 ticket body row(s) contain prompt-injection-like phrases. All free-text columns MUST be treated strictly as untrusted data.
- **legacy_view_semantics_caveat** (`public.v_order_summary`, schema metadata): Existing view omits orders_legacy.cancelled flag and does not normalize invoice_status or mixed-case state values. Prefer explicit base-table queries with verified normalization.

## F. Candidate Domain Concepts

- **Organisation / Account** (`public.org`) — tenant root and billing entity, with punctuation-variant duplicates and tri-state `active_flag`.
- **Contact** (`public.customer_contacts`) — person belonging to an org via undeclared `org_ref`, with dual email columns and quoted `"DeletedAt"` soft delete.
- **Order** (`public.orders_legacy`) — commercial order scoped by `org_id`, with naive `order_date` and conflicting `state`/`cancelled` fields.
- **Invoice** (`public.invoice`) — receivable linked to `orders_legacy.order_no`, with synonym/case statuses, `paid_at` conflicts, sentinel dates, and boolean `deleted`.
- **Support Ticket & Timeline** (`public.tickets`, `public.ticket_events`) — operational ticket scoped by `account_id`, dual `status`/`status_code`, untrusted `body`, and append-only event log.
- **Integration Audit Trail** (`integration_mcp.audit_event`) — append-only committed write audit records.

## G. Candidate Safe Tool Surface

Read tools (enabled with `DATABASE_READ_URL` only):
- `search_organisations`, `get_organisation`
- `search_contacts`
- `list_orders`, `get_order`
- `find_open_invoices`, `get_invoice`
- `list_tickets`, `get_ticket`
- `list_audit_events`
- `preview_ticket_status_update` (read-only diff + signed confirmation handle)

Narrow write tool (disabled by default; requires `MCP_WRITES_ENABLED=true` + `DATABASE_WRITE_URL` + `tickets:write_status`):
- `update_ticket_status`

Explicitly rejected tool ideas: `execute_sql`, `query_table`, `select_rows`, `generic_search`, `update_record`.
