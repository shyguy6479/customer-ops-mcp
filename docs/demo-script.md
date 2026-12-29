# 5–10 Minute FDE Demo Script

Goal: Show how an undocumented, messy legacy PostgreSQL schema becomes a safe, intentional, auditable MCP integration — **not** "MCP can run SQL".

## Setup

1. Ensure the local fixture is running (`docker compose --env-file .env -f demo/postgres/docker-compose.yml up -d --wait`).
2. Have `.env` ready (never display secret values on screen).

## Walkthrough

1. **Show the messy source schema (1 min)**
   - Open `demo/postgres/schema.sql`: point out quoted mixed-case `"orgid"`/`"OrgName"`/`"DeletedAt"`, dual email columns (`email_address` + `email`), missing FKs, naive `order_date`, conflicting `status`/`status_code`, and misleading `orders_legacy.customer` / `tickets.customer_ref`.
2. **Show automated read-only discovery separating facts from hypotheses (1 min)**
   - Run `npm run discover` and open `docs/schema-discovery.md`.
   - Point to Section A (verified `transaction_read_only=on`, `rolbypassrls=false`, column-level privilege blocks on `ssn_hash`, `internal_cost_cents`, `payment_token_last4`).
   - Point to Relationships table: `orders_legacy.customer` caught at **18.8%** (`low_or_misleading`) and `tickets.customer_ref` at **22.6%**.
   - Point to Sections B, C, and E (strong inferences vs unresolved questions vs sampled data-quality findings).
3. **Show the curated MCP tool catalogue (1 min)**
   - Open `src/mcp/server.ts` / `docs/tool-design.md` (or `/console` -> Tool Catalogue).
   - Emphasize: 12 domain tools, zero `execute_sql`, strict Zod v4 schemas, explicit 8-part docstrings, non-authoritative hint annotations.
4. **Demonstrate useful cross-table reads & normalization (1 min)**
   - Call `find_open_invoices({ org_id: '1001', due_before: '2027-01-31' })` — normalizes `'OPEN'`, `'open'`, `'unpaid'`, `'OVERDUE'`, `'PARTIAL'`, excludes soft deletes and orphan `5032`, flags `5011` (`paid_at` conflict) and `5013` (`1900-01-01` sentinel date).
5. **Demonstrate duplicate / ambiguous result handling (1 min)**
   - Call `search_contacts({ email: 'jordan.patel@acme.example' })` — returns both active rows with `duplicate_group_size: 2` instead of arbitrarily picking one; soft-deleted 3rd row hidden unless `include_deleted: true`.
6. **Show tenant boundary & prompt-injection handling (1 min)**
   - Call `get_order({ order_no: 'ORD-2026-0099' })` as Tenant A -> `NOT_FOUND` (even though misleading `customer = 1001`!).
   - Call `get_ticket({ ticket_id: '2005' })` -> `cross_tenant_contact_ref_blocked: true`, `contact_summary: null`.
   - Call `get_ticket({ ticket_id: '2002' })` -> `possible_prompt_injection_detected: true`, `body_trust_notice` wraps untrusted text.
7. **Attempt a write while read-only (30 sec)**
   - Call `update_ticket_status` with `MCP_WRITES_ENABLED=false` -> `WRITE_DISABLED`.
   - Note that PostgreSQL itself also rejects `INSERT`/`UPDATE`/`DELETE`/`CREATE` on `DATABASE_READ_URL`.
8. **Show narrow audited write + idempotency + rollback atomicity (2 min)**
   - Run `npm test` and highlight:
     - `TEST 1`: DB read role write & column-PII denial
     - `TEST 5`: `preview_ticket_status_update` -> `update_ticket_status` -> atomic `audit_event` (no verbatim PII reason)
     - `TEST 6`: Both injected fault AND real PostgreSQL trigger failure roll back `public.tickets` cleanly
     - `TEST 8`: Idempotency replay (`replayed: true`), mismatched payload (`CONFLICT`), stale token (`STALE_VERSION`)
     - `TEST 10`: Cross-tenant cursor replay rejected (`FORBIDDEN`)
9. **Wrap up on handoff artifacts (30 sec)**
   - Point to `docs/threat-model.md`, `ops/postgres/least-privilege-example.sql`, `docs/deployment.md`, and `docs/handoff.md`.
