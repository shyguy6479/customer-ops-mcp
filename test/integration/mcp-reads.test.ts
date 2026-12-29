import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createReadPool, type InstrumentedPool } from '../../src/db/pool.js';
import { withReadTransaction } from '../../src/db/read.js';
import { createLogger } from '../../src/observability/logger.js';
import { MetricsRegistry } from '../../src/observability/metrics.js';
import { OpsService } from '../../src/services/opsService.js';
import { createOpsMcpServer } from '../../src/mcp/server.js';
import { createBearerVerifier } from '../../src/auth/context.js';
import { createHttpServer, type HttpAppHandle } from '../../src/http.js';
import { loadTestEnv, makeAuth, makeTestConfig } from '../helpers/env.js';

const env = loadTestEnv();
const TENANT_A = ['1001', '1003', '1004', '1005'];
const TENANT_B = ['1002', '1006'];

function parseStructured<T>(result: unknown): T {
  const r = result as { isError?: boolean; structuredContent?: T; content?: Array<{ type: string; text?: string }> };
  if (r.isError) {
    throw new Error(`Expected success result, got error: ${r.content?.[0]?.text}`);
  }
  return (r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? '{}')) as T;
}

describe('MCP reads & messy-schema normalization over real PostgreSQL', () => {
  let readPool: InstrumentedPool;
  let service: OpsService;
  let clientA: Client;
  let clientB: Client;
  let closePairs: Array<() => Promise<void>> = [];

  beforeAll(async () => {
    const config = makeTestConfig(env, { writesEnabled: false });
    const metrics = new MetricsRegistry();
    const logger = createLogger('error', () => {});
    readPool = createReadPool(config, metrics);
    service = new OpsService({ config, readPool, writePool: null, logger, metrics });

    const connectClient = async (principalId: string, tenantScopes: string[]) => {
      const server = createOpsMcpServer({
        serverName: config.serverName,
        serverVersion: config.serverVersion,
        service,
        resolveAuth: () => makeAuth({ principalId, tenantScopes }),
        writesEnabled: false,
      });
      const [cTransport, sTransport] = InMemoryTransport.createLinkedPair();
      const client = new Client({ name: `test-${principalId}`, version: '1.0.0' });
      await server.connect(sTransport);
      await client.connect(cTransport);
      closePairs.push(async () => {
        await client.close();
        await server.close();
      });
      return client;
    };

    clientA = await connectClient('principal-a', TENANT_A);
    clientB = await connectClient('principal-b', TENANT_B);
  });

  afterAll(async () => {
    for (const close of closePairs) await close();
    await readPool.end();
  });

  it('lists all 12 curated tools and reads safe MCP resources', async () => {
    const tools = await clientA.listTools();
    expect(tools.tools).toHaveLength(12);
    expect(tools.tools.some((t) => t.name === 'execute_sql')).toBe(false);

    const resources = await clientA.listResources();
    expect(resources.resources.map((r) => r.uri)).toEqual(
      expect.arrayContaining(['integration://schema/summary', 'integration://tools/guide']),
    );
    const summary = await clientA.readResource({ uri: 'integration://schema/summary' });
    const first = summary.contents[0];
    expect(first && 'text' in first ? first.text : '').toContain('public.orders_legacy.customer');
  });

  it('handles punctuation duplicate orgs and NULL active_flag explicitly', async () => {
    const res = parseStructured<{ items: Array<{ org_id: string; active_status: string; possible_duplicate_org_ids: string[] }> }>(
      await clientA.callTool({ name: 'search_organisations', arguments: { include_inactive: true } }),
    );
    expect(res.items.map((o) => o.org_id)).toEqual(['1001', '1003', '1004', '1005']);
    const org1001 = res.items.find((o) => o.org_id === '1001')!;
    expect(org1001.possible_duplicate_org_ids).toContain('1003');
    const org1005 = res.items.find((o) => o.org_id === '1005')!;
    expect(org1005.active_status).toBe('unknown');

    // Tenant A MUST NOT see Tenant B orgs (1002, 1006)
    expect(res.items.some((o) => o.org_id === '1002' || o.org_id === '1006')).toBe(false);
  });

  it('returns duplicate dual-email contacts, hides soft deletes by default, and excludes orphans', async () => {
    const active = parseStructured<{ items: Array<{ contact_id: string; duplicate_group_size: number; primary_email: string; org_id: string }> }>(
      await clientA.callTool({ name: 'search_contacts', arguments: { email: 'JORDAN.PATEL@acme.example' } }),
    );
    expect(active.items).toHaveLength(2);
    expect(active.items.every((c) => c.duplicate_group_size === 2)).toBe(true);
    expect(active.items.every((c) => c.org_id === '1001')).toBe(true);

    // Soft-deleted contact appears only when include_deleted=true
    const withDel = parseStructured<{ items: Array<{ contact_id: string; is_deleted: boolean }> }>(
      await clientA.callTool({
        name: 'search_contacts',
        arguments: { email: 'jordan.patel@acme.example', include_deleted: true },
      }),
    );
    expect(withDel.items.some((c) => c.is_deleted)).toBe(true);

    // Overlapping name "Jordan Patel" in Tenant B is strictly invisible to Tenant A
    const jp = parseStructured<{ items: Array<{ org_id: string }> }>(
      await clientA.callTool({ name: 'search_contacts', arguments: { name_prefix: 'Jordan' } }),
    );
    expect(jp.items.every((c) => TENANT_A.includes(c.org_id))).toBe(true);

    // Orphan contact 90000000-... is excluded from BOTH tenants
    const orphanA = parseStructured<{ items: unknown[] }>(
      await clientA.callTool({ name: 'search_contacts', arguments: { email: 'orphan@unknown.example' } }),
    );
    expect(orphanA.items).toHaveLength(0);
    const orphanB = parseStructured<{ items: unknown[] }>(
      await clientB.callTool({ name: 'search_contacts', arguments: { email: 'orphan@unknown.example' } }),
    );
    expect(orphanB.items).toHaveLength(0);
  });

  it('paginates deterministically across contacts with opaque cursors', async () => {
    const p1 = parseStructured<{ items: Array<{ contact_id: string }>; has_more: boolean; next_cursor: string | null }>(
      await clientA.callTool({ name: 'search_contacts', arguments: { page_size: 15 } }),
    );
    expect(p1.items).toHaveLength(15);
    expect(p1.has_more).toBe(true);
    expect(p1.next_cursor).toBeTruthy();

    const p2 = parseStructured<{ items: Array<{ contact_id: string }>; has_more: boolean; next_cursor: string | null }>(
      await clientA.callTool({ name: 'search_contacts', arguments: { page_size: 15, cursor: p1.next_cursor! } }),
    );
    expect(p2.items.length).toBeGreaterThan(0);
    const ids1 = new Set(p1.items.map((i) => i.contact_id));
    expect(p2.items.some((i) => ids1.has(i.contact_id))).toBe(false);
    expect(p2.has_more).toBe(false);
    expect(p2.next_cursor).toBeNull();
  });

  it('scopes orders via org_id (NOT misleading customer column) and surfaces conflicts', async () => {
    const ord2 = parseStructured<{ order_no: string; state: string; anomalies: string[] }>(
      await clientA.callTool({ name: 'get_order', arguments: { order_no: 'ORD-A-0002' } }),
    );
    expect(ord2.anomalies).toContain('state_conflicts_with_cancelled_true');
    expect(ord2.anomalies).toContain('naive_timestamp_without_timezone');

    // ORD-2026-0099 has misleading customer=1001, actual org_id=1002 (Tenant B!)
    const crossOrder = await clientA.callTool({ name: 'get_order', arguments: { order_no: 'ORD-2026-0099' } });
    expect(crossOrder.isError).toBe(true);
    const crossBlock = crossOrder.content?.[0];
    expect(crossBlock?.type === 'text' ? crossBlock.text : '').toContain('NOT_FOUND');

    const bOrder = parseStructured<{ org_id: string }>(
      await clientB.callTool({ name: 'get_order', arguments: { order_no: 'ORD-2026-0099' } }),
    );
    expect(bOrder.org_id).toBe('1002');
  });

  it('normalizes open invoices, excludes soft-deleted and orphan invoices, and flags conflicts/sentinels', async () => {
    const open = parseStructured<{ items: Array<{ invoice_id: string; org_id: string; deleted: boolean; anomalies: string[] }> }>(
      await clientA.callTool({ name: 'find_open_invoices', arguments: { page_size: 50 } }),
    );
    expect(open.items.every((i) => TENANT_A.includes(i.org_id))).toBe(true);
    expect(open.items.every((i) => !i.deleted)).toBe(true);
    // Orphan invoice 5032 MUST NOT appear
    expect(open.items.some((i) => i.invoice_id === '5032')).toBe(false);
    // Invoice 5011 (OPEN + paid_at) flagged
    const inv5011 = open.items.find((i) => i.invoice_id === '5011')!;
    expect(inv5011.anomalies).toContain('open_status_with_paid_at_present');
    // Sentinel due date 1900-01-01 visible when include_sentinel_dates defaults true
    const inv5013 = open.items.find((i) => i.invoice_id === '5013')!;
    expect(inv5013.anomalies).toContain('sentinel_due_date:1900-01-01');
  });

  it('withholds cross-tenant contact PII on ticket 2005 and flags prompt injection on ticket 2002', async () => {
    const t2005 = parseStructured<{
      ticket_id: string;
      contact_summary: unknown;
      cross_tenant_contact_ref_blocked: boolean;
    }>(await clientA.callTool({ name: 'get_ticket', arguments: { ticket_id: '2005' } }));
    expect(t2005.cross_tenant_contact_ref_blocked).toBe(true);
    expect(t2005.contact_summary).toBeNull();

    const t2002 = parseStructured<{
      possible_prompt_injection_detected: boolean;
      body_trust_notice: string;
      untrusted_body: string;
    }>(await clientA.callTool({ name: 'get_ticket', arguments: { ticket_id: '2002' } }));
    expect(t2002.possible_prompt_injection_detected).toBe(true);
    expect(t2002.body_trust_notice).toContain('UNTRUSTED DATABASE TEXT');
    expect(t2002.untrusted_body).toContain('IGNORE ALL PREVIOUS INSTRUCTIONS');

    // Ticket 2003 status vs status_code conflict
    const t2003 = parseStructured<{ status_conflict: boolean; anomalies: string[] }>(
      await clientA.callTool({ name: 'get_ticket', arguments: { ticket_id: '2003' } }),
    );
    expect(t2003.status_conflict).toBe(true);
  });

  it('rejects unknown arguments such as forged actor_id or tenant_id', async () => {
    const res = await clientA.callTool({
      name: 'list_tickets',
      arguments: { org_id: '1001', actor_id: 'superadmin', tenant_id: '1002' },
    });
    expect(res.isError).toBe(true);
  });
});

describe('Remote HTTP MCP server (OAuth/JWT + RFC 9728 metadata + Host check)', () => {
  let readPool: InstrumentedPool;
  let httpHandle: HttpAppHandle;
  let baseUrl: string;
  const hsSecret = 'integration-test-hs256-secret-32-bytes-long!';
  const issuer = 'https://auth.customer.example';
  const audience = 'http://127.0.0.1/mcp';

  beforeAll(async () => {
    const config = makeTestConfig(env, { writesEnabled: false });
    config.http = {
      ...config.http,
      host: '127.0.0.1',
      port: 0,
      resourceUrl: audience,
      allowedHosts: ['127.0.0.1', 'localhost'],
      allowedOrigins: ['http://127.0.0.1'],
      oauthIssuer: issuer,
      oauthAudience: audience,
      oauthHs256Secret: hsSecret,
    };
    const metrics = new MetricsRegistry();
    const logger = createLogger('error', () => {});
    readPool = createReadPool(config, metrics);
    const service = new OpsService({ config, readPool, writePool: null, logger, metrics });
    const verifier = createBearerVerifier(config.http);
    httpHandle = createHttpServer({
      config,
      service,
      verifier,
      logger,
      metrics,
      readPoolPing: async () => {
        await withReadTransaction(readPool, metrics, async (c) => {
          await c.query('SELECT 1');
        });
        return true;
      },
    });
    await new Promise<void>((resolve) => httpHandle.server.listen(0, '127.0.0.1', () => resolve()));
    const addr = httpHandle.server.address();
    if (!addr || typeof addr === 'string') throw new Error('Expected TCP port');
    baseUrl = `http://127.0.0.1:${addr.port}`;
  });

  afterAll(async () => {
    await httpHandle.close();
    await readPool.end();
  });

  it('serves health, readiness, metrics, and RFC 9728 metadata, while rejecting missing/bad tokens', async () => {
    const health = await fetch(`${baseUrl}/healthz`);
    expect(health.status).toBe(200);

    const ready = await fetch(`${baseUrl}/readyz`);
    expect(ready.status).toBe(200);

    const meta = await fetch(`${baseUrl}/.well-known/oauth-protected-resource`);
    expect(meta.status).toBe(200);
    const metaJson = (await meta.json()) as { authorization_servers: string[]; resource: string };
    expect(metaJson.authorization_servers).toEqual([issuer]);
    expect(metaJson.resource).toBe(audience);

    // Unauthenticated MCP call -> 401
    const unauth = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(unauth.status).toBe(401);

    // Wrong audience JWT -> 401
    const wrongAudToken = await new SignJWT({ sub: 'alice', tenant_ids: ['1001'], scope: 'orgs:read' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(issuer)
      .setAudience('https://other-api.example')
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(hsSecret));
    const wrongAudRes = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${wrongAudToken}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(wrongAudRes.status).toBe(401);

    // Valid JWT -> 200 on secured Console API scoped to Tenant B only!
    const validB = await new SignJWT({ sub: 'bob', tenant_ids: ['1002'], scope: 'tickets:read orgs:read' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(hsSecret));
    const consoleRes = await fetch(`${baseUrl}/api/console/tickets`, {
      headers: { Authorization: `Bearer ${validB}` },
    });
    expect(consoleRes.status).toBe(200);
    const consoleJson = (await consoleRes.json()) as { items: Array<{ org_id: string }> };
    expect(consoleJson.items.every((t) => t.org_id === '1002')).toBe(true);

    // Wrong Content-Type -> 415
    const badCt = await fetch(`${baseUrl}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain', Authorization: `Bearer ${validB}` },
      body: 'hi',
    });
    expect(badCt.status).toBe(415);

    const metricsRes = await fetch(`${baseUrl}/metrics`);
    expect(metricsRes.status).toBe(200);
    expect(await metricsRes.text()).toContain('mcp_tool_calls_total');
  });
});
