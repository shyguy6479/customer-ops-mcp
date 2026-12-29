# customer-ops-mcp

Production-minded **Model Context Protocol (MCP)** integration server (TypeScript, official **MCP TypeScript SDK v2** implementing the **2026-07-28** specification, Zod v4, `node-postgres`) built over an intentionally messy, poorly documented PostgreSQL B2B operations, customer support, and invoicing database.

> **Important fixture notice:** The local PostgreSQL fixture in `demo/postgres/` exists for development/demo purposes only. Production tool semantics, tenant boundaries, and status normalizations **must** be validated against the actual customer schema via `npm run discover`.

## What Is This?

An adapter layer that turns an awkward legacy PostgreSQL schema into 12 curated, domain-oriented MCP tools (11 read/preview tools + 1 optional, disabled-by-default write tool) plus 2 safe read-only MCP resources (`integration://schema/summary`, `integration://tools/guide`).

It is **not** a text-to-SQL server. There is no `execute_sql`, `query_table`, `select_rows`, or generic `update_record` tool.

### SDK / Architecture Choice (ADR Summary)

- **Runtime & Language:** TypeScript (ESM, Node.js 22+) with `@modelcontextprotocol/server` v2.6.0, `@modelcontextprotocol/node` v2.1.3, `@modelcontextprotocol/client` v2.6.0, and `zod` v4.
- **Database Client:** Explicit schema-qualified, parameterised SQL via `pg` (`node-postgres`) — no ORM hiding unfamiliar legacy columns or weakening query auditability.
- **Transports:** Local `stdio` (`serveStdio`) and remote Streamable HTTP (`createMcpHandler` + `toNodeHandler`, RFC 9728 OAuth protected-resource metadata, `jose` JWT verification).
- **Optional UI:** Restrained operator-grade Integration Console served from `/console` (zero direct browser DB access; routes strictly through the same Bearer-authenticated `OpsService`).

## Why This Tool Surface?

Automated read-only discovery (`docs/schema-discovery.md` & `docs/schema-facts.json`) uncovered real legacy hazards that raw table exposure would push onto models:

| Observed Messiness | Curated MCP Surface Solution |
| --- | --- |
| Mixed-case quoted identifiers (`"orgid"`, `"OrgName"`, `"DeletedAt"`) | Clean domain field names (`org_id`, `org_name`, `deleted_at`) |
| Dual email columns (`email_address` / `email`) & case duplicates | `search_contacts` checks both, surfaces `secondary_email` & `duplicate_group_size` |
| Undeclared FKs + orphan rows (`org_ref=999999`, `ORD-ORPHAN-404`) | High-match inferences documented explicitly; orphans excluded from tenant-scoped views |
| Misleading ID columns (`orders_legacy.customer` 18.8%, `tickets.customer_ref` 22.6%) | **Never** used for joins or tenant scoping; scoped strictly via `org_id` / `account_id` |
| Status synonyms & conflicts (`OPEN`/`open`/`unpaid`/`OVERDUE`, `state` vs `cancelled`, `status` vs `status_code`) | Centralized normalizers + explicit `anomalies` / `status_conflict` flags |
| Naive `orders_legacy.order_date` (`timestamp without time zone`) | Returned as `order_date_local_naive` with explicit timezone warning |
| Cross-tenant contact reference on `tickets` (`2005`) | Foreign contact PII withheld (`cross_tenant_contact_ref_blocked: true`) |
| Prompt-injection text in `tickets.body` (`2002`) | Flagged as `untrusted_body` + `body_trust_notice` + `possible_prompt_injection_detected` |
| Trigger `trg_tickets_touch_updated_at` | Microsecond-exact `updated_at_token` CAS prevents JS millisecond truncation races |

See [docs/schema-discovery.md](docs/schema-discovery.md) and [docs/tool-design.md](docs/tool-design.md) for full details.

## How Do I Run It Locally?

```bash
# 1. Install dependencies
npm install

# 2. Create gitignored .env from template (populate random local passwords + 32+ char CURSOR_SIGNING_SECRET)
cp .env.example .env

# 3. Start PostgreSQL 17 fixture (runs schema.sql, seed.sql, 03-roles.sh)
docker compose --env-file .env -f demo/postgres/docker-compose.yml up -d --wait

# 4. Run read-only schema discovery (writes docs/schema-facts.json and docs/schema-discovery.md)
npm run discover

# 5. Typecheck, static SQL-safety check, and build
npm run lint && npm run build

# 6. Run full unit + real-PostgreSQL integration + security acceptance suite
npm test

# 7. Run stdio MCP server
npm start

# 8. Or run local Streamable HTTP MCP server + Integration Console (/console)
npm run start:http
# In another shell, mint a short-lived local dev JWT for /console or /mcp:
npm run mint-jwt -- --sub local-operator --tenants 1001,1003,1004,1005
```

## How Do I Connect a Real Customer Database?

1. Request a **read-only** PostgreSQL credential first (`DATABASE_READ_URL`) — ideally pointing at a staging database or read replica with TLS (`sslmode=verify-full`). Do **not** paste credentials into chat or commit them to Git.
2. Leave `MCP_WRITES_ENABLED=false` and `DATABASE_WRITE_URL` unset.
3. Set `CURSOR_SIGNING_SECRET` (32+ random bytes), `LOCAL_STDIO_PRINCIPAL_ID`, `LOCAL_STDIO_TENANT_SCOPES`, and `LOCAL_STDIO_PERMISSIONS` (or OAuth env vars for HTTP mode — see [docs/deployment.md](docs/deployment.md)).
4. Run `npm run discover` and verify Sections A–E before enabling any tools against production.

## Provisioning Least-Privilege Access

Review [ops/postgres/least-privilege-example.sql](ops/postgres/least-privilege-example.sql) and [ops/postgres/README.md](ops/postgres/README.md) with the customer DBA. Runtime roles explicitly enforce:
- `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS`
- `search_path = pg_catalog` + schema-qualified SQL
- Column-level `SELECT` on `mcp_read_role` excluding `tax_id_last4`, `ssn_hash`, `notes`, `internal_cost_cents`, `payment_token_last4`
- `default_transaction_read_only = on` + `BEGIN READ ONLY` per request

## Read-Only By Default & Enabling Writes

Writes require **all four** independent gates:
1. `MCP_WRITES_ENABLED=true` (literally `"true"`, fail-closed otherwise).
2. Dedicated `DATABASE_WRITE_URL` credential (`mcp_write_role` — never loaded when writes are disabled).
3. Server-derived principal permission `tickets:write_status`.
4. Valid tenant ownership, transition invariant, microsecond-exact `expected_updated_at_token`, and caller-supplied `idempotency_key`.

Every successful mutation commits `UPDATE public.tickets`, `INSERT INTO public.ticket_events`, `INSERT INTO integration_mcp.audit_event`, and `INSERT INTO integration_mcp.idempotency_key` in **one atomic PostgreSQL transaction**. Failed/denied attempts emit separately to structured JSON stderr logs so rolled-back transactions never lose denial telemetry or emit fake success records.

## Tenancy & Sensitive Data

- **Observed tenancy mechanism (fixture):** Legacy `public.*` tables have **no RLS enabled**. Tenant isolation is enforced centrally by server-derived `tenantScopes` predicates in `src/security/tenant.ts` and every query module (never trusting model-supplied `tenant_id`). Opt-in RLS policy SQL is included in `ops/postgres/least-privilege-example.sql`.
- **Sensitive data policy:** High-sensitivity columns are excluded both by DB column grants and explicit SQL projection lists. Logs, audit payloads, errors, and discovery reports pass through `src/security/redaction.ts`. Verbatim free-text `reason` values are intentionally **not** persisted in `audit_event`.

## Documentation & Handoff Index

- [docs/schema-discovery.md](docs/schema-discovery.md) & [docs/schema-facts.json](docs/schema-facts.json) — Observed facts, inferences, unresolved questions, anomalies
- [docs/tool-design.md](docs/tool-design.md) — Mapping messy tables to the 12 curated MCP tools
- [docs/threat-model.md](docs/threat-model.md) — 24 threats, mitigations, residual risks, test coverage
- [ops/postgres/least-privilege-example.sql](ops/postgres/least-privilege-example.sql) — DBA-reviewable role/grant/RLS template
- [docs/deployment.md](docs/deployment.md) — Local stdio, MCP client config, remote HTTP OAuth, Docker, and Vercel serverless ([`api/index.ts`](api/index.ts), [`vercel.json`](vercel.json))
- [docs/handoff.md](docs/handoff.md) — Audit trade-offs & customer go-live verification checklist
- [docs/demo-script.md](docs/demo-script.md) — 5–10 minute FDE demo walkthrough
