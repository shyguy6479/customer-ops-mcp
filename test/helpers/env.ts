import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AppConfig } from '../../src/config.js';
import { READ_ONLY_PERMISSIONS, type Permission } from '../../src/auth/permissions.js';
import type { AuthContext } from '../../src/auth/context.js';
import { randomUUID } from 'node:crypto';

export function loadTestEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  const envPath = join(process.cwd(), '.env');
  if (existsSync(envPath)) {
    for (const line of readFileSync(envPath, 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq === -1) continue;
      out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
  }
  return { ...out, ...(process.env as Record<string, string>) };
}

export function makeTestConfig(env: Record<string, string>, opts?: { writesEnabled?: boolean; statementTimeoutMs?: number }): AppConfig {
  const readUrl = env.DATABASE_READ_URL;
  const writeUrl = env.DATABASE_WRITE_URL;
  const secret = env.CURSOR_SIGNING_SECRET;
  if (!readUrl || !secret) {
    throw new Error('DATABASE_READ_URL and CURSOR_SIGNING_SECRET must be present in .env for integration tests.');
  }
  const writesEnabled = opts?.writesEnabled ?? false;
  return {
    serverName: 'customer-ops-mcp',
    serverVersion: '1.0.0-test',
    databaseReadUrl: readUrl,
    writesEnabled,
    databaseWriteUrl: writesEnabled ? writeUrl : undefined,
    dbConnectTimeoutMs: 5000,
    dbStatementTimeoutMs: opts?.statementTimeoutMs ?? 5000,
    dbIdleInTxTimeoutMs: 10_000,
    dbPoolMax: 5,
    cursorSigningSecret: secret,
    logLevel: 'error',
    rateLimitMaxPerMinute: 1000,
    localStdio: {
      principalId: 'test-operator',
      tenantScopes: ['1001', '1003', '1004', '1005'],
      permissions: [...READ_ONLY_PERMISSIONS],
    },
    http: {
      host: '127.0.0.1',
      port: 0,
      resourceUrl: 'http://127.0.0.1:0/mcp',
      allowedOrigins: ['http://127.0.0.1'],
      allowedHosts: ['127.0.0.1', 'localhost'],
      oauthIssuer: 'https://issuer.test.example',
      oauthAudience: 'http://127.0.0.1:0/mcp',
      oauthJwksUri: undefined,
      oauthHs256Secret: 'test-hs256-signing-secret-must-be-32-chars-minimum',
    },
  };
}

export function makeAuth(opts: {
  principalId: string;
  tenantScopes: string[];
  permissions?: Permission[];
}): AuthContext {
  return {
    principalId: opts.principalId,
    actorType: 'operator',
    tenantScopes: opts.tenantScopes,
    permissions: opts.permissions ?? [...READ_ONLY_PERMISSIONS],
    authMethod: 'stdio_env',
    requestId: randomUUID(),
    traceId: randomUUID(),
  };
}
