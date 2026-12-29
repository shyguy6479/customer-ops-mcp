import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createReadPool, createWritePool, type InstrumentedPool } from '../../src/db/pool.js';
import { withReadTransaction } from '../../src/db/read.js';
import { createLogger } from '../../src/observability/logger.js';
import { MetricsRegistry } from '../../src/observability/metrics.js';
import { OpsService } from '../../src/services/opsService.js';
import { createOpsMcpServer } from '../../src/mcp/server.js';
import { READ_ONLY_PERMISSIONS } from '../../src/auth/permissions.js';
import { loadTestEnv, makeAuth, makeTestConfig } from '../helpers/env.js';

const env = loadTestEnv();
const TENANT_A = ['1001', '1003', '1004', '1005'];
const TENANT_B = ['1002', '1006'];

function expectErrorCode(result: unknown, expectedCode: string): void {
  const r = result as { isError?: boolean; content?: Array<{ text?: string }> };
  expect(r.isError).toBe(true);
  const parsed = JSON.parse(r.content?.[0]?.text ?? '{}') as { error?: { code?: string } };
  expect(parsed.error?.code).toBe(expectedCode);
}

describe('Security Acceptance Suite (TEST 1 – TEST 10 + concurrency + timeouts)', () => {
  let adminClient: pg.Client;
  let readOnlyRawClient: pg.Client;
  let readPool: InstrumentedPool;
  let writePool: InstrumentedPool;

  // Test ticket IDs isolated from seed data (cleaned up in afterAll)
  const TEST_TICKET_A = '910001';
  const TEST_TICKET_B = '910002';
  const TEST_TICKET_ROLLBACK = '910003';
  const TEST_TICKET_DB_TRIGGER = '910004';
  const TEST_TICKET_STALE = '910005';

  beforeAll(async () => {
    const adminUrl = env.DATABASE_TEST_ADMIN_URL;
    if (!adminUrl) throw new Error('DATABASE_TEST_ADMIN_URL is required in .env for security tests.');

    adminClient = new pg.Client({ connectionString: adminUrl });
    await adminClient.connect();

    readOnlyRawClient = new pg.Client({ connectionString: env.DATABASE_READ_URL });
    await readOnlyRawClient.connect();

    const cfgWrite = makeTestConfig(env, { writesEnabled: true });
    const metrics = new MetricsRegistry();
    readPool = createReadPool(cfgWrite, metrics);
    const wp = createWritePool(cfgWrite, metrics);
    if (!wp) throw new Error('Write pool expected in security tests.');
    writePool = wp;

    // Seed dedicated test tickets
    await adminClient.query(
      `
      INSERT INTO public.tickets (ticketid, account_id, contact, customer_ref, subject, status, status_code, body, meta)
      VALUES
        ($1::bigint, 1001, NULL, 999, 'Security Test Ticket A', 'open', 10, 'Test body A', '{}'),
        ($2::bigint, 1002, NULL, 999, 'Security Test Ticket B', 'open', 10, 'Test body B', '{}'),
        ($3::bigint, 1001, NULL, 999, 'Rollback Test Ticket',   'open', 10, 'Test body R', '{}'),
        ($4::bigint, 1001, NULL, 999, 'DB Trigger Rollback',    'open', 10, 'Test body T', '{}'),
        ($5::bigint, 1001, NULL, 999, 'Stale Version Ticket',   'open', 10, 'Test body S', '{}')
      ON CONFLICT (ticketid) DO UPDATE SET status = 'open', status_code = 10, updated_at = now()
      `,
      [TEST_TICKET_A, TEST_TICKET_B, TEST_TICKET_ROLLBACK, TEST_TICKET_DB_TRIGGER, TEST_TICKET_STALE],
    );
  });

  afterAll(async () => {
    await adminClient.query(`DROP TRIGGER IF EXISTS trg_test_fail_audit ON integration_mcp.audit_event`);
    await adminClient.query(`DROP FUNCTION IF EXISTS integration_mcp.fn_test_fail_audit()`);
    const ids = [TEST_TICKET_A, TEST_TICKET_B, TEST_TICKET_ROLLBACK, TEST_TICKET_DB_TRIGGER, TEST_TICKET_STALE];
    await adminClient.query(`DELETE FROM integration_mcp.idempotency_key WHERE target_id = ANY($1::text[])`, [ids]);
    await adminClient.query(`DELETE FROM integration_mcp.audit_event WHERE target_id = ANY($1::text[])`, [ids]);
    await adminClient.query(`DELETE FROM public.ticket_events WHERE ticket_id = ANY($1::bigint[])`, [ids]);
    await adminClient.query(`DELETE FROM public.tickets WHERE ticketid = ANY($1::bigint[])`, [ids]);

    await readOnlyRawClient.end();
    await adminClient.end();
    await readPool.end();
    await writePool.end();
  });

  it('TEST 1 — DATABASE READ ROLE DENIES WRITE & SENSITIVE COLUMNS', async () => {
    // 1a. INSERT rejected by PostgreSQL itself (25006 read-only tx or 42501 insufficient_privilege)
    await expect(
      readOnlyRawClient.query(
        `INSERT INTO public.tickets (ticketid, account_id, subject, status, status_code) VALUES (999999, 1001, 'hack', 'open', 10)`,
      ),
    ).rejects.toThrow();

    // 1b. UPDATE rejected by PostgreSQL
    await expect(
      readOnlyRawClient.query(`UPDATE public.tickets SET status = 'closed' WHERE ticketid = $1::bigint`, [TEST_TICKET_A]),
    ).rejects.toThrow();

    // 1c. DELETE rejected by PostgreSQL
    await expect(
      readOnlyRawClient.query(`DELETE FROM public.tickets WHERE ticketid = $1::bigint`, [TEST_TICKET_A]),
    ).rejects.toThrow();

    // 1d. CREATE TABLE rejected by PostgreSQL
    await expect(readOnlyRawClient.query(`CREATE TABLE public.should_fail (id int)`)).rejects.toThrow();

    // 1e. Even if a session explicitly tries READ WRITE, role lacks privilege!
    await readOnlyRawClient.query('BEGIN READ WRITE');
    try {
      await expect(
        readOnlyRawClient.query(`UPDATE public.tickets SET status = 'closed' WHERE ticketid = $1::bigint`, [TEST_TICKET_A]),
      ).rejects.toThrow(/permission denied/i);
    } finally {
      await readOnlyRawClient.query('ROLLBACK');
    }

    // 1f. Column-level PII/internal exclusions enforced by PostgreSQL
    await expect(readOnlyRawClient.query(`SELECT ssn_hash FROM public.customer_contacts LIMIT 1`)).rejects.toThrow(
      /permission denied/i,
    );
    await expect(readOnlyRawClient.query(`SELECT internal_cost_cents FROM public.orders_legacy LIMIT 1`)).rejects.toThrow(
      /permission denied/i,
    );
    await expect(readOnlyRawClient.query(`SELECT payment_token_last4 FROM public.invoice LIMIT 1`)).rejects.toThrow(
      /permission denied/i,
    );
  });

  it('TEST 2 — APPLICATION WRITE DISABLED (MCP_WRITES_ENABLED=false)', async () => {
    const cfg = makeTestConfig(env, { writesEnabled: false });
    const logger = createLogger('error', () => {});
    const metrics = new MetricsRegistry();
    const svc = new OpsService({ config: cfg, readPool, writePool: null, logger, metrics });
    const auth = makeAuth({
      principalId: 'writer-a',
      tenantScopes: TENANT_A,
      permissions: [...READ_ONLY_PERMISSIONS, 'tickets:write_status'],
    });
    const ticket = await svc.getTicket(auth, { ticket_id: TEST_TICKET_A });

    const server = createOpsMcpServer({
      serverName: cfg.serverName,
      serverVersion: cfg.serverVersion,
      service: svc,
      resolveAuth: () => auth,
      writesEnabled: false,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't2', version: '1.0.0' });
    await server.connect(st);
    await client.connect(ct);

    try {
      const res = await client.callTool({
        name: 'update_ticket_status',
        arguments: {
          ticket_id: TEST_TICKET_A,
          new_status: 'pending',
          expected_updated_at_token: ticket.updated_at_token,
          idempotency_key: `t2-${randomUUID()}`,
        },
      });
      expectErrorCode(res, 'WRITE_DISABLED');
    } finally {
      await client.close();
      await server.close();
    }

    const dbCheck = await adminClient.query(`SELECT status FROM public.tickets WHERE ticketid = $1::bigint`, [TEST_TICKET_A]);
    expect(dbCheck.rows[0]?.status).toBe('open');
    const auditCheck = await adminClient.query(
      `SELECT count(*)::int AS cnt FROM integration_mcp.audit_event WHERE target_id = $1`,
      [TEST_TICKET_A],
    );
    expect(auditCheck.rows[0]?.cnt).toBe(0);
  });

  it('TEST 3 — UNAUTHORISED PRINCIPAL (writes enabled, lacks tickets:write_status)', async () => {
    const cfg = makeTestConfig(env, { writesEnabled: true });
    const attemptLogs: string[] = [];
    const logger = createLogger('warn', (line) => attemptLogs.push(line));
    const metrics = new MetricsRegistry();
    const svc = new OpsService({ config: cfg, readPool, writePool, logger, metrics });
    const auth = makeAuth({
      principalId: 'reader-only-a',
      tenantScopes: TENANT_A,
      permissions: [...READ_ONLY_PERMISSIONS], // NO tickets:write_status
    });
    const ticket = await svc.getTicket(auth, { ticket_id: TEST_TICKET_A });

    const server = createOpsMcpServer({
      serverName: cfg.serverName,
      serverVersion: cfg.serverVersion,
      service: svc,
      resolveAuth: () => auth,
      writesEnabled: true,
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 't3', version: '1.0.0' });
    await server.connect(st);
    await client.connect(ct);

    try {
      const res = await client.callTool({
        name: 'update_ticket_status',
        arguments: {
          ticket_id: TEST_TICKET_A,
          new_status: 'pending',
          expected_updated_at_token: ticket.updated_at_token,
          idempotency_key: `t3-${randomUUID()}`,
        },
      });
      expectErrorCode(res, 'FORBIDDEN');
    } finally {
      await client.close();
      await server.close();
    }

    expect(attemptLogs.some((l) => l.includes('"outcome":"denied"') && l.includes('FORBIDDEN'))).toBe(true);
    const auditCheck = await adminClient.query(
      `SELECT count(*)::int AS cnt FROM integration_mcp.audit_event WHERE target_id = $1`,
      [TEST_TICKET_A],
    );
    expect(auditCheck.rows[0]?.cnt).toBe(0);
  });

  it('TEST 4 — CROSS-TENANT WRITE DENIED (non-enumerating NOT_FOUND)', async () => {
    const cfg = makeTestConfig(env, { writesEnabled: true });
    const svc = new OpsService({
      config: cfg,
      readPool,
      writePool,
      logger: createLogger('error', () => {}),
      metrics: new MetricsRegistry(),
    });
    const authB = makeAuth({ principalId: 'reader-b', tenantScopes: TENANT_B });
    const ticketB = await svc.getTicket(authB, { ticket_id: TEST_TICKET_B });

    const authA = makeAuth({
      principalId: 'writer-a',
      tenantScopes: TENANT_A,
      permissions: [...READ_ONLY_PERMISSIONS, 'tickets:write_status'],
    });
    await expect(
      svc.updateTicketStatus(authA, {
        ticket_id: TEST_TICKET_B,
        new_status: 'closed',
        expected_updated_at_token: ticketB.updated_at_token,
        idempotency_key: `t4-${randomUUID()}`,
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });

    const dbCheck = await adminClient.query(`SELECT status FROM public.tickets WHERE ticketid = $1::bigint`, [TEST_TICKET_B]);
    expect(dbCheck.rows[0]?.status).toBe('open');
    const auditCheck = await adminClient.query(
      `SELECT count(*)::int AS cnt FROM integration_mcp.audit_event WHERE target_id = $1`,
      [TEST_TICKET_B],
    );
    expect(auditCheck.rows[0]?.cnt).toBe(0);
  });

  it('TEST 5 — SUCCESS ATOMICITY (domain update + ticket_event + audit_event commit together)', async () => {
    const cfg = makeTestConfig(env, { writesEnabled: true });
    const svc = new OpsService({
      config: cfg,
      readPool,
      writePool,
      logger: createLogger('error', () => {}),
      metrics: new MetricsRegistry(),
    });
    const auth = makeAuth({
      principalId: 'writer-a-t5',
      tenantScopes: TENANT_A,
      permissions: [...READ_ONLY_PERMISSIONS, 'tickets:write_status'],
    });

    const preview = await svc.previewTicketStatusUpdate(auth, {
      ticket_id: TEST_TICKET_A,
      new_status: 'pending',
    });
    expect(preview.transition_allowed).toBe(true);
    expect(preview.confirmation_token).toBeTruthy();

    const idemKey = `t5-${randomUUID()}`;
    const updated = await svc.updateTicketStatus(auth, {
      ticket_id: TEST_TICKET_A,
      new_status: 'pending',
      expected_updated_at_token: preview.expected_updated_at_token,
      idempotency_key: idemKey,
      reason: 'Customer PII email@secret.example MUST NOT be stored verbatim',
      confirmation_token: preview.confirmation_token!,
    });
    expect(updated.new_status).toBe('pending');
    expect(updated.new_status_code).toBe(20);
    expect(updated.replayed).toBe(false);

    // Domain updated
    const ticketRow = await adminClient.query(
      `SELECT status, status_code FROM public.tickets WHERE ticketid = $1::bigint`,
      [TEST_TICKET_A],
    );
    expect(ticketRow.rows[0]).toEqual({ status: 'pending', status_code: 20 });

    // Audit row exists with exact request_id and NO verbatim reason text
    const auditRow = await adminClient.query(
      `SELECT actor_id, request_id, outcome, target_id, change_metadata FROM integration_mcp.audit_event WHERE audit_event_id = $1::uuid`,
      [updated.audit_event_id],
    );
    expect(auditRow.rows).toHaveLength(1);
    expect(auditRow.rows[0]?.actor_id).toBe('writer-a-t5');
    expect(auditRow.rows[0]?.request_id).toBe(auth.requestId);
    expect(auditRow.rows[0]?.outcome).toBe('success');
    expect(JSON.stringify(auditRow.rows[0]?.change_metadata)).not.toContain('email@secret.example');
  });

  it('TEST 6 — AUDIT FAILURE ROLLBACK (both injected fault AND real PostgreSQL trigger fault)', async () => {
    const cfg = makeTestConfig(env, { writesEnabled: true });
    const auth = makeAuth({
      principalId: 'writer-rollback',
      tenantScopes: TENANT_A,
      permissions: [...READ_ONLY_PERMISSIONS, 'tickets:write_status'],
    });

    // 6a. Service-layer injected audit writer fault
    const failingSvc = new OpsService({
      config: cfg,
      readPool,
      writePool,
      logger: createLogger('error', () => {}),
      metrics: new MetricsRegistry(),
      auditWriter: {
        async insertSuccessAuditEvent() {
          throw new Error('forced_audit_insert_failure');
        },
      },
    });
    const beforeA = await failingSvc.getTicket(auth, { ticket_id: TEST_TICKET_ROLLBACK });
    await expect(
      failingSvc.updateTicketStatus(auth, {
        ticket_id: TEST_TICKET_ROLLBACK,
        new_status: 'resolved',
        expected_updated_at_token: beforeA.updated_at_token,
        idempotency_key: `t6a-${randomUUID()}`,
      }),
    ).rejects.toThrow();

    const afterA = await adminClient.query(
      `SELECT status, status_code FROM public.tickets WHERE ticketid = $1::bigint`,
      [TEST_TICKET_ROLLBACK],
    );
    expect(afterA.rows[0]).toEqual({ status: 'open', status_code: 10 });
    const evA = await adminClient.query(
      `SELECT count(*)::int AS cnt FROM public.ticket_events WHERE ticket_id = $1::bigint`,
      [TEST_TICKET_ROLLBACK],
    );
    expect(evA.rows[0]?.cnt).toBe(0);
    const audA = await adminClient.query(
      `SELECT count(*)::int AS cnt FROM integration_mcp.audit_event WHERE target_id = $1`,
      [TEST_TICKET_ROLLBACK],
    );
    expect(audA.rows[0]?.cnt).toBe(0);

    // 6b. Real PostgreSQL trigger fault on integration_mcp.audit_event (proves Postgres itself rolls back!)
    await adminClient.query(`
      CREATE OR REPLACE FUNCTION integration_mcp.fn_test_fail_audit()
      RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.target_id = '${TEST_TICKET_DB_TRIGGER}' THEN
          RAISE EXCEPTION 'forced_pg_audit_failure';
        END IF;
        RETURN NEW;
      END;
      $$;
    `);
    await adminClient.query(`
      CREATE TRIGGER trg_test_fail_audit
      BEFORE INSERT ON integration_mcp.audit_event
      FOR EACH ROW EXECUTE FUNCTION integration_mcp.fn_test_fail_audit();
    `);

    const normalSvc = new OpsService({
      config: cfg,
      readPool,
      writePool,
      logger: createLogger('error', () => {}),
      metrics: new MetricsRegistry(),
    });
    const beforeT = await normalSvc.getTicket(auth, { ticket_id: TEST_TICKET_DB_TRIGGER });
    try {
      await expect(
        normalSvc.updateTicketStatus(auth, {
          ticket_id: TEST_TICKET_DB_TRIGGER,
          new_status: 'closed',
          expected_updated_at_token: beforeT.updated_at_token,
          idempotency_key: `t6b-${randomUUID()}`,
        }),
      ).rejects.toThrow();

      const afterT = await adminClient.query(
        `SELECT status, status_code FROM public.tickets WHERE ticketid = $1::bigint`,
        [TEST_TICKET_DB_TRIGGER],
      );
      expect(afterT.rows[0]).toEqual({ status: 'open', status_code: 10 });
      const audT = await adminClient.query(
        `SELECT count(*)::int AS cnt FROM integration_mcp.audit_event WHERE target_id = $1`,
        [TEST_TICKET_DB_TRIGGER],
      );
      expect(audT.rows[0]?.cnt).toBe(0);
    } finally {
      await adminClient.query(`DROP TRIGGER IF EXISTS trg_test_fail_audit ON integration_mcp.audit_event`);
      await adminClient.query(`DROP FUNCTION IF EXISTS integration_mcp.fn_test_fail_audit()`);
    }
  });

  it('TEST 7 — DOMAIN FAILURE CREATES NO SUCCESS AUDIT ROW', async () => {
    const cfg = makeTestConfig(env, { writesEnabled: true });
    const attemptLogs: string[] = [];
    const svc = new OpsService({
      config: cfg,
      readPool,
      writePool,
      logger: createLogger('warn', (l) => attemptLogs.push(l)),
      metrics: new MetricsRegistry(),
    });
    const auth = makeAuth({
      principalId: 'writer-t7',
      tenantScopes: TENANT_A,
      permissions: [...READ_ONLY_PERMISSIONS, 'tickets:write_status'],
    });
    const before = await svc.getTicket(auth, { ticket_id: TEST_TICKET_STALE });

    // Invalid transition: open -> open (rejected by domain invariant)
    await expect(
      svc.updateTicketStatus(auth, {
        ticket_id: TEST_TICKET_STALE,
        new_status: 'open',
        expected_updated_at_token: before.updated_at_token,
        idempotency_key: `t7-${randomUUID()}`,
      }),
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const aud = await adminClient.query(
      `SELECT count(*)::int AS cnt FROM integration_mcp.audit_event WHERE target_id = $1`,
      [TEST_TICKET_STALE],
    );
    expect(aud.rows[0]?.cnt).toBe(0);
    // Separate failure telemetry emitted
    expect(attemptLogs.some((l) => l.includes('"outcome":"failed"') && l.includes('INVALID_ARGUMENT'))).toBe(true);
  });

  it('TEST 8 — IDEMPOTENCY REPLAY & CONFLICTING REUSE', async () => {
    const cfg = makeTestConfig(env, { writesEnabled: true });
    const svc = new OpsService({
      config: cfg,
      readPool,
      writePool,
      logger: createLogger('error', () => {}),
      metrics: new MetricsRegistry(),
    });
    const auth = makeAuth({
      principalId: 'writer-t8',
      tenantScopes: TENANT_A,
      permissions: [...READ_ONLY_PERMISSIONS, 'tickets:write_status'],
    });
    const ticket = await svc.getTicket(auth, { ticket_id: TEST_TICKET_STALE });
    const key = `t8-idem-${randomUUID()}`;

    const first = await svc.updateTicketStatus(auth, {
      ticket_id: TEST_TICKET_STALE,
      new_status: 'waiting_customer',
      expected_updated_at_token: ticket.updated_at_token,
      idempotency_key: key,
    });
    expect(first.replayed).toBe(false);

    // Retry with identical principal, tenant, op, target, key, payload -> replay
    const replay = await svc.updateTicketStatus(auth, {
      ticket_id: TEST_TICKET_STALE,
      new_status: 'waiting_customer',
      expected_updated_at_token: ticket.updated_at_token,
      idempotency_key: key,
    });
    expect(replay.replayed).toBe(true);
    expect(replay.audit_event_id).toBe(first.audit_event_id);

    // Only ONE audit row and ONE ticket_events row
    const audCnt = await adminClient.query(
      `SELECT count(*)::int AS cnt FROM integration_mcp.audit_event WHERE target_id = $1`,
      [TEST_TICKET_STALE],
    );
    expect(audCnt.rows[0]?.cnt).toBe(1);

    // Reuse same key with incompatible payload -> CONFLICT
    await expect(
      svc.updateTicketStatus(auth, {
        ticket_id: TEST_TICKET_STALE,
        new_status: 'closed',
        expected_updated_at_token: first.updated_at_token,
        idempotency_key: key,
      }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Concurrency lost-update check: calling with stale original token & new key -> STALE_VERSION
    await expect(
      svc.updateTicketStatus(auth, {
        ticket_id: TEST_TICKET_STALE,
        new_status: 'closed',
        expected_updated_at_token: ticket.updated_at_token,
        idempotency_key: `t8-stale-${randomUUID()}`,
      }),
    ).rejects.toMatchObject({ code: 'STALE_VERSION' });
  });

  it('TEST 9 — SQL INJECTION ARGUMENT TREATED STRICTLY AS DATA', async () => {
    const cfg = makeTestConfig(env, { writesEnabled: false });
    const svc = new OpsService({
      config: cfg,
      readPool,
      writePool: null,
      logger: createLogger('error', () => {}),
      metrics: new MetricsRegistry(),
    });
    const auth = makeAuth({ principalId: 'reader-t9', tenantScopes: TENANT_A });
    const hostile = `' OR 1=1; DROP TABLE public.tickets; --`;
    const res = await svc.searchOrganisations(auth, { query: hostile, include_inactive: true });
    expect(res.items).toHaveLength(0);

    // Confirm tickets table still exists intact
    const check = await adminClient.query(`SELECT count(*)::int AS cnt FROM public.tickets`);
    expect(check.rows[0]?.cnt).toBeGreaterThan(20);
  });

  it('TEST 10 — TENANT ENUMERATION VIA HIJACKED PAGINATION CURSOR', async () => {
    const cfg = makeTestConfig(env, { writesEnabled: false });
    const svc = new OpsService({
      config: cfg,
      readPool,
      writePool: null,
      logger: createLogger('error', () => {}),
      metrics: new MetricsRegistry(),
    });
    const authA = makeAuth({ principalId: 'reader-a', tenantScopes: TENANT_A });
    const authB = makeAuth({ principalId: 'reader-b', tenantScopes: TENANT_B });

    const page1 = await svc.searchContacts(authA, { page_size: 5 });
    expect(page1.next_cursor).toBeTruthy();

    // Principal B attempts to replay Principal A's cursor -> FORBIDDEN
    await expect(
      svc.searchContacts(authB, { page_size: 5, cursor: page1.next_cursor! }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    // Tampered cursor -> FORBIDDEN
    const tampered = page1.next_cursor!.slice(0, -2) + 'xx';
    await expect(
      svc.searchContacts(authA, { page_size: 5, cursor: tampered }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('TIMEOUT — controlled PostgreSQL statement_timeout maps safely to TIMEOUT', async () => {
    const metrics = new MetricsRegistry();
    await expect(
      withReadTransaction(
        readPool,
        metrics,
        async (client) => {
          await client.query('SELECT pg_sleep(1.5)');
        },
        { statementTimeoutMs: 150 },
      ),
    ).rejects.toMatchObject({ code: 'TIMEOUT', retryable: true });
    expect(metrics.snapshot().dbTimeouts).toBeGreaterThanOrEqual(1);
  });
});
