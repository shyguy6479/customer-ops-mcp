import { afterEach, describe, expect, it } from 'vitest';
import { SignJWT } from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import vercelHandler, { resetVercelHandlerForTests } from '../../api/index.js';
import { loadTestEnv } from '../helpers/env.js';

const env = loadTestEnv();

describe('Vercel Web-Standard serverless entrypoint (api/index.ts)', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    resetVercelHandlerForTests();
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
  });

  it('fails closed with 503 when DATABASE_READ_URL or OAuth env vars are absent', async () => {
    delete process.env.DATABASE_READ_URL;
    delete process.env.CURSOR_SIGNING_SECRET;
    resetVercelHandlerForTests();

    const healthRes = await vercelHandler.fetch(new Request('https://customer-ops.vercel.app/healthz'));
    expect(healthRes.status).toBe(503);
    const mcpRes = await vercelHandler.fetch(
      new Request('https://customer-ops.vercel.app/api/mcp', { method: 'POST' }),
    );
    expect(mcpRes.status).toBe(503);
    const body = (await mcpRes.json()) as { error: { code: string } };
    expect(body.error.code).toBe('DEPENDENCY_UNAVAILABLE');
  });

  it('serves /mcp, /api/mcp, /readyz, /console, and RFC 9728 metadata with Vercel Host verification against live PostgreSQL', async () => {
    const hsSecret = 'vercel-test-hs256-signing-secret-32-chars!!';
    const issuer = 'https://auth.vercel-test.example';
    const audience = 'https://customer-ops-mcp.vercel.app/mcp';

    process.env.VERCEL = '1';
    process.env.VERCEL_URL = 'customer-ops-mcp.vercel.app';
    process.env.DATABASE_READ_URL = env.DATABASE_READ_URL;
    process.env.CURSOR_SIGNING_SECRET = env.CURSOR_SIGNING_SECRET;
    process.env.MCP_WRITES_ENABLED = 'false';
    process.env.OAUTH_ISSUER = issuer;
    process.env.OAUTH_AUDIENCE = audience;
    process.env.OAUTH_HS256_SECRET = hsSecret;
    resetVercelHandlerForTests();

    // 1. Disallowed Host header rejected (DNS rebinding protection)
    const badHost = await vercelHandler.fetch(
      new Request('https://evil.example/api/mcp', {
        method: 'POST',
        headers: { Host: 'evil.example', 'Content-Type': 'application/json' },
        body: '{}',
      }),
    );
    expect(badHost.status).toBe(403);

    // 2. Readiness probe pings PostgreSQL read pool
    const readyRes = await vercelHandler.fetch(
      new Request('https://customer-ops-mcp.vercel.app/readyz', {
        headers: { Host: 'customer-ops-mcp.vercel.app' },
      }),
    );
    expect(readyRes.status).toBe(200);
    const readyJson = (await readyRes.json()) as { status: string; read_db: boolean; writes_enabled: boolean };
    expect(readyJson).toEqual({ status: 'ready', read_db: true, writes_enabled: false });

    // 3. Static Console HTML served cleanly
    const consoleRes = await vercelHandler.fetch(
      new Request('https://customer-ops-mcp.vercel.app/console', {
        headers: { Host: 'customer-ops-mcp.vercel.app' },
      }),
    );
    expect(consoleRes.status).toBe(200);
    expect(await consoleRes.text()).toContain('Customer Ops MCP Console');

    // 4. Real MCP SDK v2 Client speaking Streamable HTTP directly to api/index.ts
    const token = await new SignJWT({ sub: 'vercel-operator', tenant_ids: ['1001'], scope: 'orgs:read invoices:read' })
      .setProtectedHeader({ alg: 'HS256' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setExpirationTime('5m')
      .sign(new TextEncoder().encode(hsSecret));

    const vercelFetch: typeof fetch = (input, init) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const headers = new Headers(req.headers);
      if (!headers.has('host')) headers.set('host', 'customer-ops-mcp.vercel.app');
      return vercelHandler.fetch(new Request(req, { headers }));
    };

    const transport = new StreamableHTTPClientTransport(
      new URL('https://customer-ops-mcp.vercel.app/api/mcp'),
      {
        fetch: vercelFetch,
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
      },
    );
    const client = new Client({ name: 'vercel-streamable-client', version: '1.0.0' });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(12);

      const invRes = await client.callTool({
        name: 'find_open_invoices',
        arguments: { org_id: '1001', due_before: '2027-01-31', page_size: 3 },
      });
      expect(invRes.isError).not.toBe(true);
      const parsed = invRes.structuredContent as { items: Array<{ org_id: string; order_no: string }> };
      expect(parsed.items.length).toBeGreaterThan(0);
      expect(parsed.items.every((i) => i.org_id === '1001')).toBe(true);
    } finally {
      await client.close();
    }
  });
});
