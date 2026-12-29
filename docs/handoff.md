# FDE Handoff Checklist & Audit Trade-offs

## Atomic Success Auditing vs Separately Durable Failure Logging

PostgreSQL transaction semantics guarantee that rows inserted inside a transaction which later rolls back are **discarded**. Therefore:

- **Committed successful writes (`integration_mcp.audit_event`)**: written inside the **exact same PostgreSQL transaction** as `UPDATE public.tickets`, `INSERT INTO public.ticket_events`, and `INSERT INTO integration_mcp.idempotency_key`. If the audit insert fails, PostgreSQL rolls back the entire mutation. There is no committed state where a domain write succeeded without its audit row.
- **Denied/failed/conflicting write attempts (`mcp.write_attempt`)**: emitted via the **separate** structured JSON stderr logger (`src/audit/auditService.ts`), which survives DB transaction rollback and never creates misleading `outcome = 'success'` records. In production, ship stderr logs to an immutable log sink (Cloud Logging, Datadog, Splunk, Loki).

## Customer Verification Checklist Before Production Go-Live

- [ ] Re-run `npm run discover` against the **real** customer staging/read-replica database and diff against `docs/schema-discovery.md`.
- [ ] Confirm which `orgid` values constitute separate tenant boundaries versus merged legal subsidiaries (e.g. `1001` vs `1003`).
- [ ] Confirm timezone semantics for naive `timestamp without time zone` columns (`orders_legacy.order_date`).
- [ ] Confirm business rules for `org.active_flag IS NULL`, `invoice.due_dt` sentinel dates (`1900-01-01`, `9999-12-31`), and conflicting status pairs (`state`/`cancelled`, `invoice_status`/`paid_at`, `tickets.status`/`status_code`).
- [ ] Confirm which email column (`email_address` vs `email`) is authoritative when both are populated and disagree.
- [ ] Confirm whether `orders_legacy.customer` and `tickets.customer_ref` are safe to omit from `mcp_read_role` grants entirely.
- [ ] Confirm allowed ticket status transitions in `src/domain/ticketStatusPolicy.ts` (e.g. reopening `closed` tickets).
- [ ] Confirm retention/cleanup policy for `integration_mcp.idempotency_key` (e.g. 30–90 days via offline `integration_owner` job).
- [ ] Provision split least-privilege DB roles using DBA-reviewed `ops/postgres/least-privilege-example.sql`.
- [ ] Confirm `DATABASE_READ_URL` enforces TLS (`sslmode=verify-full`) and fails `INSERT`/`UPDATE`/`DELETE`/`CREATE`.
- [ ] Verify whether existing customer apps tolerate enabling RLS on domain tables as additional defense in depth.
- [ ] Rotate `CURSOR_SIGNING_SECRET` on a scheduled cadence (invalidates in-flight 15-min cursors and 5-min confirmation tokens cleanly).
- [ ] Leave `MCP_WRITES_ENABLED=false` until the customer signs off on write scope, OAuth `tickets:write_status` scope assignment, and human-confirmation workflow.
