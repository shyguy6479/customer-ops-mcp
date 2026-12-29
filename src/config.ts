import { z } from 'zod/v4';
import { ALL_PERMISSIONS, type Permission } from './auth/permissions.js';

export interface AppConfig {
  serverName: string;
  serverVersion: string;
  databaseReadUrl: string;
  writesEnabled: boolean;
  databaseWriteUrl: string | undefined;
  dbConnectTimeoutMs: number;
  dbStatementTimeoutMs: number;
  dbIdleInTxTimeoutMs: number;
  dbPoolMax: number;
  cursorSigningSecret: string;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  rateLimitMaxPerMinute: number;
  localStdio: {
    principalId: string | undefined;
    tenantScopes: string[];
    permissions: Permission[];
  };
  http: {
    host: string;
    port: number;
    resourceUrl: string | undefined;
    allowedOrigins: string[];
    allowedHosts: string[];
    oauthIssuer: string | undefined;
    oauthAudience: string | undefined;
    oauthJwksUri: string | undefined;
    oauthHs256Secret: string | undefined;
  };
}

const PermissionSet = new Set<string>(ALL_PERMISSIONS);

function parsePositiveInt(raw: string | undefined, fallback: number, name: string, max = 120_000): number {
  if (!raw || raw.trim() === '') return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 100 && name.includes('TIMEOUT') || parsed < 1 || parsed > max) {
    throw new Error(`Invalid numeric configuration for ${name}.`);
  }
  return parsed;
}

function parseCsv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Loads runtime configuration from environment variables.
 * - Fails closed if DATABASE_READ_URL or CURSOR_SIGNING_SECRET is missing.
 * - NEVER loads DATABASE_WRITE_URL unless MCP_WRITES_ENABLED is literally "true".
 * - Never includes raw secret values in thrown errors.
 */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const databaseReadUrl = env.DATABASE_READ_URL?.trim();
  if (!databaseReadUrl) {
    throw new Error('Missing required environment variable: DATABASE_READ_URL');
  }
  try {
    const parsed = new URL(databaseReadUrl);
    if (!parsed.protocol.startsWith('postgres')) {
      throw new Error('invalid protocol');
    }
  } catch {
    throw new Error('DATABASE_READ_URL must be a valid postgres:// or postgresql:// URL.');
  }

  // Write capability is strictly opt-in and fail-closed.
  const writesEnabled = env.MCP_WRITES_ENABLED === 'true';
  let databaseWriteUrl: string | undefined;
  if (writesEnabled) {
    const candidate = env.DATABASE_WRITE_URL?.trim();
    if (!candidate) {
      throw new Error('MCP_WRITES_ENABLED=true requires a separate DATABASE_WRITE_URL.');
    }
    try {
      const parsed = new URL(candidate);
      if (!parsed.protocol.startsWith('postgres')) {
        throw new Error('invalid protocol');
      }
    } catch {
      throw new Error('DATABASE_WRITE_URL must be a valid postgres:// or postgresql:// URL.');
    }
    databaseWriteUrl = candidate;
  }

  const cursorSigningSecret = env.CURSOR_SIGNING_SECRET?.trim();
  if (!cursorSigningSecret || cursorSigningSecret.length < 32) {
    throw new Error('CURSOR_SIGNING_SECRET is required and must be at least 32 characters long.');
  }

  const rawLogLevel = env.LOG_LEVEL ?? 'info';
  const logLevel = z.enum(['debug', 'info', 'warn', 'error']).parse(rawLogLevel);

  const rawPermissions = parseCsv(env.LOCAL_STDIO_PERMISSIONS);
  for (const p of rawPermissions) {
    if (!PermissionSet.has(p)) {
      throw new Error(`Unknown permission in LOCAL_STDIO_PERMISSIONS: ${p}`);
    }
  }

  const rawScopes = parseCsv(env.LOCAL_STDIO_TENANT_SCOPES);
  for (const s of rawScopes) {
    if (!/^\d+$/.test(s)) {
      throw new Error('LOCAL_STDIO_TENANT_SCOPES must contain comma-separated numeric org IDs.');
    }
  }

  const portRaw = env.MCP_HTTP_PORT?.trim();
  const port = portRaw ? Number(portRaw) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('MCP_HTTP_PORT must be an integer between 1 and 65535.');
  }

  return {
    serverName: env.MCP_SERVER_NAME?.trim() || 'customer-ops-mcp',
    serverVersion: env.MCP_SERVER_VERSION?.trim() || '1.0.0',
    databaseReadUrl,
    writesEnabled,
    databaseWriteUrl,
    dbConnectTimeoutMs: parsePositiveInt(env.DB_CONNECT_TIMEOUT_MS, 5000, 'DB_CONNECT_TIMEOUT_MS'),
    dbStatementTimeoutMs: parsePositiveInt(env.DB_STATEMENT_TIMEOUT_MS, 5000, 'DB_STATEMENT_TIMEOUT_MS'),
    dbIdleInTxTimeoutMs: parsePositiveInt(env.DB_IDLE_IN_TX_TIMEOUT_MS, 10_000, 'DB_IDLE_IN_TX_TIMEOUT_MS'),
    dbPoolMax: parsePositiveInt(env.DB_POOL_MAX, 10, 'DB_POOL_MAX', 100),
    cursorSigningSecret,
    logLevel,
    rateLimitMaxPerMinute: parsePositiveInt(env.RATE_LIMIT_MAX_PER_MINUTE, 120, 'RATE_LIMIT_MAX_PER_MINUTE', 10_000),
    localStdio: {
      principalId: env.LOCAL_STDIO_PRINCIPAL_ID?.trim() || undefined,
      tenantScopes: rawScopes,
      permissions: rawPermissions as Permission[],
    },
    http: {
      host: env.MCP_HTTP_HOST?.trim() || '127.0.0.1',
      port,
      resourceUrl: env.MCP_RESOURCE_URL?.trim() || undefined,
      allowedOrigins: parseCsv(env.MCP_ALLOWED_ORIGINS),
      allowedHosts: parseCsv(env.MCP_ALLOWED_HOSTS),
      oauthIssuer: env.OAUTH_ISSUER?.trim() || undefined,
      oauthAudience: env.OAUTH_AUDIENCE?.trim() || undefined,
      oauthJwksUri: env.OAUTH_JWKS_URI?.trim() || undefined,
      oauthHs256Secret: env.OAUTH_HS256_SECRET?.trim() || undefined,
    },
  };
}
