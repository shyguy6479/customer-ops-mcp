# PostgreSQL Security & Role Provisioning

> Do not execute `least-privilege-example.sql` blindly on production. Review every grant with the customer DBA against the real database schema.

## Role Architecture

| Role | Env Var | Purpose | Key Attributes |
| --- | --- | --- | --- |
| `integration_owner` | *(offline migration only)* | Owns `integration_mcp.audit_event` and `integration_mcp.idempotency_key` | `NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS` |
| `mcp_read_role` | `DATABASE_READ_URL` | Default runtime for all read tools and `scripts/discover-schema.ts` | `default_transaction_read_only = on`, `search_path = pg_catalog`, `statement_timeout = 5s`, column-scoped `SELECT` only |
| `mcp_write_role` | `DATABASE_WRITE_URL` | Loaded **only** when `MCP_WRITES_ENABLED=true` | Column-scoped `UPDATE (status, status_code, updated_at)` on `public.tickets`, `INSERT` on `public.ticket_events`, append-only `SELECT/INSERT` on `integration_mcp.*` |

## Search-Path Hardening

Both runtime roles set `search_path = pg_catalog`, and every SQL statement in `src/db/queries/` uses explicit schema-qualified object names (`public.org`, `integration_mcp.audit_event`, etc.). Default `CREATE` on schema `public` is revoked from `PUBLIC` to prevent object-shadowing attacks.

## Assessing an Existing Broad Customer Credential

If the customer initially provides a role broader than `mcp_read_role`:
1. Run `npm run discover` and check Section A (`rolsuper`, `rolcreatedb`, `rolcreaterole`, `rolreplication`, `rolbypassrls`, inherited memberships, and `PUBLIC` privileges).
2. Document the gap before production rollout — do **not** claim least privilege is achieved when connecting as a table owner, superuser, or `BYPASSRLS` role.
3. Hand `least-privilege-example.sql` to the DBA to provision split roles (and verify `pg_hba.conf` + TLS `sslmode=verify-full` restrictions).

## Row-Level Security (RLS)

In the local fixture, `public.*` tables intentionally have `RLS = false` to mirror typical legacy databases. Tenant isolation is therefore enforced centrally via server-derived predicates in `src/security/tenant.ts` and every query module. Opt-in RLS policy SQL is included commented in `least-privilege-example.sql` (coordinate carefully with upstream customer applications before enabling `FORCE ROW LEVEL SECURITY`).
