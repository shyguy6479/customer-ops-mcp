-- LOCAL DEVELOPMENT / DEMO FIXTURE ONLY.
-- Intentionally messy B2B operations, customer support, and invoicing schema.
-- Production tool semantics MUST be validated against the actual customer schema.

CREATE SCHEMA IF NOT EXISTS public;
CREATE SCHEMA IF NOT EXISTS integration_mcp;

-- Lock down default PUBLIC creation privileges on both schemas.
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA integration_mcp FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Legacy customer tables in public (intentionally inconsistent conventions)
-- ---------------------------------------------------------------------------

-- 1. Organisations: mixed-case quoted identifiers, Y/N/NULL active_flag, JSONB metadata
CREATE TABLE public.org (
  "orgid" bigint PRIMARY KEY,
  "OrgName" text NOT NULL,
  active_flag char(1),
  meta jsonb,
  created timestamptz NOT NULL DEFAULT now()
);

-- 2. Customer contacts: NO declared FK on org_ref, dual email columns,
--    quoted mixed-case soft-delete column, PII + sensitive internal columns
CREATE TABLE public.customer_contacts (
  contact_id uuid PRIMARY KEY,
  org_ref bigint,
  email_address text,
  email text,
  full_name text,
  phone text,
  tax_id_last4 text,
  ssn_hash text,
  notes text,
  "DeletedAt" timestamptz,
  status_txt text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_customer_contacts_org_ref ON public.customer_contacts (org_ref);
CREATE INDEX idx_customer_contacts_email_lower ON public.customer_contacts (lower(email)) WHERE email IS NOT NULL;
CREATE INDEX idx_customer_contacts_email_addr_lower ON public.customer_contacts (lower(email_address)) WHERE email_address IS NOT NULL;

-- 3. Orders (legacy): naive timestamp without time zone, misleading "customer" column
--    (actually legacy ERP code, NOT org.orgid!), conflicting state vs cancelled boolean
CREATE TABLE public.orders_legacy (
  order_no text PRIMARY KEY,
  customer bigint,
  org_id bigint,
  state varchar(40),
  order_date timestamp without time zone NOT NULL,
  cancelled boolean,
  total_cents integer NOT NULL,
  currency char(3) NOT NULL DEFAULT 'USD',
  internal_cost_cents integer,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_orders_legacy_org_id ON public.orders_legacy (org_id);
CREATE INDEX idx_orders_legacy_order_date ON public.orders_legacy (order_date DESC, order_no DESC);

-- 4. Invoice (singular naming): undeclared FK to orders_legacy.order_no,
--    mixed-case/synonym statuses, boolean soft delete, sentinel dates, sensitive last4
CREATE TABLE public.invoice (
  id bigint PRIMARY KEY,
  order_no text,
  invoice_status text,
  paid_at timestamptz,
  due_dt date,
  amount numeric(12, 2) NOT NULL,
  currency char(3),
  deleted boolean NOT NULL DEFAULT false,
  payment_token_last4 text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_invoice_order_no ON public.invoice (order_no);
CREATE INDEX idx_invoice_due_dt ON public.invoice (due_dt, id);

-- 5. Tickets: account_id references org.orgid (undeclared), misleading customer_ref
--    column (legacy queue code, NOT org.orgid!), dual status + status_code representation
CREATE TABLE public.tickets (
  ticketid bigint PRIMARY KEY,
  account_id bigint NOT NULL,
  contact uuid,
  customer_ref bigint,
  subject text NOT NULL,
  status text,
  status_code integer,
  owner_user_id bigint,
  body text,
  meta jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_tickets_account_updated ON public.tickets (account_id, updated_at DESC, ticketid DESC);

-- 6. Ticket events: one of the few tables WITH a declared FK
CREATE TABLE public.ticket_events (
  event_id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  ticket_id bigint NOT NULL REFERENCES public.tickets(ticketid),
  type text NOT NULL,
  old_value text,
  new_value text,
  actor_label text,
  created timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX idx_ticket_events_ticket_created ON public.ticket_events (ticket_id, created DESC, event_id DESC);

-- Legacy view discovered in customer DB (note: omits cancelled IS TRUE check!)
CREATE VIEW public.v_order_summary AS
SELECT
  o.order_no,
  o.org_id,
  o.state,
  o.order_date,
  o.total_cents,
  o.currency,
  count(i.id) AS invoice_count
FROM public.orders_legacy o
LEFT JOIN public.invoice i ON i.order_no = o.order_no AND i.deleted = false
GROUP BY o.order_no, o.org_id, o.state, o.order_date, o.total_cents, o.currency;

-- Subtle trigger on tickets: auto-updates updated_at on UPDATE
CREATE OR REPLACE FUNCTION public.fn_tickets_touch_updated_at()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
  NEW.updated_at := clock_timestamp();
  RETURN NEW;
END;
$$;

CREATE TRIGGER trg_tickets_touch_updated_at
BEFORE UPDATE ON public.tickets
FOR EACH ROW
EXECUTE FUNCTION public.fn_tickets_touch_updated_at();

-- Legacy SECURITY DEFINER function (intentional discovery finding for security review)
CREATE OR REPLACE FUNCTION public.legacy_recalc_ticket_priority(p_ticket_id bigint)
RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $$
DECLARE
  v_code integer;
BEGIN
  SELECT status_code INTO v_code FROM public.tickets WHERE ticketid = p_ticket_id;
  IF v_code = 10 THEN
    RETURN 'high';
  END IF;
  RETURN 'normal';
END;
$$;

REVOKE ALL ON FUNCTION public.legacy_recalc_ticket_priority(bigint) FROM PUBLIC;

-- ---------------------------------------------------------------------------
-- Integration-owned audit & idempotency tables (separate schema)
-- ---------------------------------------------------------------------------

CREATE TABLE integration_mcp.audit_event (
  audit_event_id uuid PRIMARY KEY,
  occurred_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  actor_id text NOT NULL,
  actor_type text NOT NULL,
  request_id text NOT NULL,
  trace_id text,
  tenant_id text NOT NULL,
  operation text NOT NULL,
  target_type text NOT NULL,
  target_id text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('success')),
  idempotency_key_hash text,
  change_metadata jsonb NOT NULL,
  server_version text NOT NULL
);

CREATE INDEX idx_audit_event_occurred ON integration_mcp.audit_event (occurred_at DESC, audit_event_id DESC);
CREATE INDEX idx_audit_event_tenant_target ON integration_mcp.audit_event (tenant_id, target_type, target_id);
CREATE INDEX idx_audit_event_request ON integration_mcp.audit_event (request_id);

CREATE TABLE integration_mcp.idempotency_key (
  principal_id text NOT NULL,
  tenant_scope_hash text NOT NULL,
  operation text NOT NULL,
  target_id text NOT NULL,
  idempotency_key text NOT NULL,
  request_hash text NOT NULL,
  response_json jsonb NOT NULL,
  audit_event_id uuid NOT NULL REFERENCES integration_mcp.audit_event(audit_event_id),
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  PRIMARY KEY (principal_id, tenant_scope_hash, operation, target_id, idempotency_key)
);

CREATE INDEX idx_idempotency_created ON integration_mcp.idempotency_key (created_at DESC);
