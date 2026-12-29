#!/bin/sh
# Runs once inside postgres docker-entrypoint-initdb.d to create least-privilege roles.
# Reads passwords from environment variables (never hardcoded in SQL or Git).
set -eu

: "${POSTGRES_DB:?POSTGRES_DB is required}"
: "${MCP_OWNER_PASSWORD:?MCP_OWNER_PASSWORD is required}"
: "${MCP_READ_PASSWORD:?MCP_READ_PASSWORD is required}"
: "${MCP_WRITE_PASSWORD:?MCP_WRITE_PASSWORD is required}"

psql -v ON_ERROR_STOP=1 \
  --username "$POSTGRES_USER" \
  --dbname "$POSTGRES_DB" \
  -v db_name="$POSTGRES_DB" \
  -v owner_pw="$MCP_OWNER_PASSWORD" \
  -v read_pw="$MCP_READ_PASSWORD" \
  -v write_pw="$MCP_WRITE_PASSWORD" <<'EOSQL'
-- Separate schema/table owner for integration_mcp (NOT used by MCP runtime)
CREATE ROLE integration_owner WITH
  LOGIN
  PASSWORD :'owner_pw'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- Read-only runtime role for MCP read tools and safe schema discovery
CREATE ROLE mcp_read_role WITH
  LOGIN
  PASSWORD :'read_pw'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

ALTER ROLE mcp_read_role SET default_transaction_read_only = on;
ALTER ROLE mcp_read_role SET search_path = pg_catalog;
ALTER ROLE mcp_read_role SET statement_timeout = '5s';
ALTER ROLE mcp_read_role SET idle_in_transaction_session_timeout = '10s';

-- Narrow write runtime role for explicitly enabled MCP write tools
CREATE ROLE mcp_write_role WITH
  LOGIN
  PASSWORD :'write_pw'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

ALTER ROLE mcp_write_role SET search_path = pg_catalog;
ALTER ROLE mcp_write_role SET statement_timeout = '5s';
ALTER ROLE mcp_write_role SET idle_in_transaction_session_timeout = '10s';

-- Transfer ownership of integration_mcp objects to integration_owner
ALTER SCHEMA integration_mcp OWNER TO integration_owner;
ALTER TABLE integration_mcp.audit_event OWNER TO integration_owner;
ALTER TABLE integration_mcp.idempotency_key OWNER TO integration_owner;

-- Restrict database CONNECT
REVOKE CONNECT ON DATABASE :"db_name" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db_name" TO integration_owner, mcp_read_role, mcp_write_role;

-- Schema usage (NO CREATE on either schema for MCP runtime roles)
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA integration_mcp FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO mcp_read_role, mcp_write_role;
GRANT USAGE ON SCHEMA integration_mcp TO integration_owner, mcp_read_role, mcp_write_role;

-- Revoke any default execute on SECURITY DEFINER legacy function
REVOKE ALL ON FUNCTION public.legacy_recalc_ticket_priority(bigint) FROM PUBLIC;

-- Read role: explicit column-level/table-level SELECT only (excludes ssn_hash, internal_cost_cents, payment_token_last4!)
GRANT SELECT ("orgid", "OrgName", active_flag, meta, created) ON public.org TO mcp_read_role;
GRANT SELECT (contact_id, org_ref, email_address, email, full_name, phone, "DeletedAt", status_txt, created_at) ON public.customer_contacts TO mcp_read_role;
GRANT SELECT (order_no, customer, org_id, state, order_date, cancelled, total_cents, currency, updated_at) ON public.orders_legacy TO mcp_read_role;
GRANT SELECT (id, order_no, invoice_status, paid_at, due_dt, amount, currency, deleted, created_at, updated_at) ON public.invoice TO mcp_read_role;
GRANT SELECT (ticketid, account_id, contact, customer_ref, subject, status, status_code, owner_user_id, body, meta, created_at, updated_at) ON public.tickets TO mcp_read_role;
GRANT SELECT (event_id, ticket_id, type, old_value, new_value, actor_label, created) ON public.ticket_events TO mcp_read_role;
GRANT SELECT ON public.v_order_summary TO mcp_read_role;
GRANT SELECT ON integration_mcp.audit_event TO mcp_read_role;

-- Write role: strictly narrow privileges required for update_ticket_status ONLY
GRANT SELECT (ticketid, account_id, status, status_code, updated_at) ON public.tickets TO mcp_write_role;
GRANT UPDATE (status, status_code, updated_at) ON public.tickets TO mcp_write_role;

-- Append-only event logging on ticket_events (no UPDATE/DELETE)
GRANT INSERT (ticket_id, type, old_value, new_value, actor_label, created) ON public.ticket_events TO mcp_write_role;
GRANT USAGE, SELECT ON SEQUENCE public.ticket_events_event_id_seq TO mcp_write_role;

-- Append-only audit & idempotency tables (no UPDATE/DELETE/TRUNCATE)
GRANT SELECT, INSERT ON integration_mcp.audit_event TO mcp_write_role;
GRANT SELECT, INSERT ON integration_mcp.idempotency_key TO mcp_write_role;
EOSQL
