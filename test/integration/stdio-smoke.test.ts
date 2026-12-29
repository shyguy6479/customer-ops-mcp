import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { loadTestEnv } from '../helpers/env.js';

function firstText(res: { content?: Array<{ type: string; text?: string }> }): string {
  const b = res.content?.[0];
  return b && b.type === 'text' && typeof b.text === 'string' ? b.text : '';
}

describe('End-to-end stdio MCP subprocess smoke test', () => {
  it('speaks clean JSON-RPC on stdout (logs only to stderr) against live PostgreSQL', async () => {
    const env = loadTestEnv();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['dist/src/index.js'],
      cwd: process.cwd(),
      env: {
        PATH: process.env.PATH ?? '',
        DATABASE_READ_URL: env.DATABASE_READ_URL ?? '',
        MCP_WRITES_ENABLED: 'false',
        CURSOR_SIGNING_SECRET: env.CURSOR_SIGNING_SECRET ?? '',
        LOCAL_STDIO_PRINCIPAL_ID: 'stdio-smoke-operator',
        LOCAL_STDIO_TENANT_SCOPES: '1001,1003,1004,1005',
        LOCAL_STDIO_PERMISSIONS: 'orgs:read,contacts:read,orders:read,invoices:read,tickets:read,audit:read',
      },
      stderr: 'pipe',
    });

    const client = new Client({ name: 'stdio-smoke-client', version: '1.0.0' });
    await client.connect(transport);
    try {
      const listed = await client.listTools();
      expect(listed.tools).toHaveLength(12);

      const invRes = await client.callTool({
        name: 'find_open_invoices',
        arguments: { org_id: '1001', due_before: '2027-01-31', page_size: 5 },
      });
      expect(invRes.isError).not.toBe(true);
      const parsed = (invRes.structuredContent ?? JSON.parse(firstText(invRes as { content?: Array<{ type: string; text?: string }> }) || '{}')) as {
        items: Array<{ org_id: string; is_considered_open: boolean }>;
      };
      expect(parsed.items.length).toBeGreaterThan(0);
      expect(parsed.items.every((i) => i.org_id === '1001' && i.is_considered_open)).toBe(true);

      // Write attempt in read-only stdio subprocess fails closed with WRITE_DISABLED
      const tktRes = await client.callTool({ name: 'get_ticket', arguments: { ticket_id: '2001' } });
      const tkt = (tktRes.structuredContent ?? JSON.parse(firstText(tktRes as { content?: Array<{ type: string; text?: string }> }) || '{}')) as {
        updated_at_token: string;
      };
      const denied = await client.callTool({
        name: 'update_ticket_status',
        arguments: {
          ticket_id: '2001',
          new_status: 'pending',
          expected_updated_at_token: tkt.updated_at_token,
          idempotency_key: 'stdio-smoke-denied-001',
        },
      });
      expect(denied.isError).toBe(true);
      expect(firstText(denied as { content?: Array<{ type: string; text?: string }> })).toContain('WRITE_DISABLED');
    } finally {
      await client.close();
    }
  });
});
