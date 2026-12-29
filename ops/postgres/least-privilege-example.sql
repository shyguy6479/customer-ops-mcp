-- REVIEWABLE DBA TEMPLATE — DO NOT BLINDLY EXECUTE AGAINST PRODUCTION.
-- Derived from observed schema discovery (docs/schema-discovery.md).
-- Replace placeholders (<db_name>, <owner_pw>, <read_pw>, <write_pw>) via your
-- secret manager or psql -v variables. Never commit real passwords to Git.

-- 1. Integration-owned schema owner (offline migrations ONLY; not used by MCP runtime)
CREATE ROLE integration_owner WITH
  LOGIN
  PASSWORD '<REPLACE_VIA_SECRET_MANAGER>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

-- 2. Default read-only MCP runtime role (DATABASE_READ_URL)
CREATE ROLE mcp_read_role WITH
  LOGIN
  PASSWORD '<REPLACE_VIA_SECRET_MANAGER>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

ALTER ROLE mcp_read_role SET default_transaction_read_only = on;
ALTER ROLE mcp_read_role SET search_path = pg_catalog;
ALTER ROLE mcp_read_role SET statement_timeout = '5s';
ALTER ROLE mcp_read_role SET idle_in_transaction_session_timeout = '10s';

-- 3. Narrow optional write role (DATABASE_WRITE_URL; ONLY loaded when MCP_WRITES_ENABLED=true)
CREATE ROLE mcp_write_role WITH
  LOGIN
  PASSWORD '<REPLACE_VIA_SECRET_MANAGER>'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS;

ALTER ROLE mcp_write_role SET search_path = pg_catalog;
ALTER ROLE mcp_write_role SET statement_timeout = '5s';
ALTER ROLE mcp_write_role SET idle_in_transaction_session_timeout = '10s';

-- 4. Lock down PUBLIC privileges & schema creation
REVOKE CONNECT ON DATABASE "<db_name>" FROM PUBLIC;
GRANT CONNECT ON DATABASE "<db_name>" TO integration_owner, mcp_read_role, mcp_write_role;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA integration_mcp FROM PUBLIC;

GRANT USAGE ON SCHEMA public TO mcp_read_role, mcp_write_role;
GRANT USAGE ON SCHEMA integration_mcp TO integration_owner, mcp_read_role, mcp_write_role;

-- Audit any SECURITY DEFINER functions in customer schemas
REVOKE ALL ON FUNCTION public.legacy_recalc_ticket_priority(bigint) FROM PUBLIC;

-- 5. Column-level SELECT grants for mcp_read_role
-- Explicitly omits: customer_contacts.tax_id_last4, ssn_hash, notes;
--                   orders_legacy.internal_cost_cents;
--                   invoice.payment_token_last4.
GRANT SELECT ("orgid", "OrgName", active_flag, meta, created) ON public.org TO mcp_read_role;
GRANT SELECT (contact_id, org_ref, email_address, email, full_name, phone, "DeletedAt", status_txt, created_at) ON public.customer_contacts TO mcp_read_role;
GRANT SELECT (order_no, customer, org_id, state, order_date, cancelled, total_cents, currency, updated_at) ON public.orders_legacy TO mcp_read_role;
GRANT SELECT (id, order_no, invoice_status, paid_at, due_dt, amount, currency, deleted, created_at, updated_at) ON public.invoice TO mcp_read_role;
GRANT SELECT (ticketid, account_id, contact, customer_ref, subject, status, status_code, owner_user_id, body, meta, created_at, updated_at) ON public.tickets TO mcp_read_role;
GRANT SELECT (event_id, ticket_id, type, old_value, new_value, actor_label, created) ON public.ticket_events TO mcp_read_role;
GRANT SELECT ON public.v_order_summary TO mcp_read_role;
GRANT SELECT ON integration_mcp.audit_event TO mcp_read_role;

-- Note: if orders_legacy.customer and tickets.customer_ref are confirmed unused,
-- omit them from mcp_read_role grants as well.

-- 6. Narrow write privileges for mcp_write_role (update_ticket_status ONLY)
-- NOT table owner, NO DELETE/TRUNCATE, NO schema CREATE, NO blanket ALL.
GRANT SELECT (ticketid, account_id, status, status_code, updated_at) ON public.tickets TO mcp_write_role;
GRANT UPDATE (status, status_code, updated_at) ON public.tickets TO mcp_write_role;

GRANT INSERT (ticket_id, type, old_value, new_value, actor_label, created) ON public.ticket_events TO mcp_write_role;
GRANT USAGE, SELECT ON SEQUENCE public.ticket_events_event_id_seq TO mcp_write_role;

-- Append-only audit & idempotency tables (no UPDATE/DELETE/TRUNCATE)
GRANT SELECT, INSERT ON integration_mcp.audit_event TO mcp_write_role;
GRANT SELECT, INSERT ON integration_mcp.idempotency_key TO mcp_write_role;

-- 7. OPTIONAL DEFENSE-IN-DEPTH RLS POLICIES (disabled in legacy fixture;
--    enable ONLY after coordinating with upstream customer application!)
-- NOTE: Enabling RLS requires ALL connecting roles (including legacy app) to
-- set `app.allowed_org_ids` per transaction or use a policy tailored to the app.
/*
ALTER TABLE public.tickets ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.tickets FORCE ROW LEVEL SECURITY;

CREATE POLICY tickets_mcp_tenant_isolation ON public.tickets
  FOR ALL
  TO mcp_read_role, mcp_write_role
  USING (account_id = ANY(string_to_array(current_setting('app.allowed_org_ids', true), ',')::bigint[]))
  WITH CHECK (account_id = ANY(string_to_array(current_setting('app.allowed_org_ids', true), ',')::bigint[]));
*/

-- 8. DBA verification queries (run after applying grants)
-- SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls
--   FROM pg_catalog.pg_roles WHERE rolname IN ('mcp_read_role', 'mcp_write_role', 'integration_owner');
-- SELECT table_schema, table_name, privilege_type, grantee
--   FROM information_schema.role_table_grants
--   WHERE grantee IN ('mcp_read_role', 'mcp_write_role', 'PUBLIC')
--     AND table_schema IN ('public', 'integration_mcp')
--   ORDER BY 1, 2, 4, 3;
