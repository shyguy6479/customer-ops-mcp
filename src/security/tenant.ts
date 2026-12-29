import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import type { AuthContext } from '../auth/context.js';
import type { Permission } from '../auth/permissions.js';
import { AppError } from '../errors.js';

export function tenantScopeHash(tenantScopes: readonly string[]): string {
  const canonical = [...new Set(tenantScopes)].sort().join(',');
  return createHash('sha256').update(canonical).digest('hex').slice(0, 32);
}

export function requirePermission(
  auth: AuthContext,
  permission: Permission,
  onDenial?: () => void,
): void {
  if (!auth.permissions.includes(permission)) {
    onDenial?.();
    throw new AppError('FORBIDDEN', `Caller lacks required permission '${permission}'.`);
  }
}

/**
 * Resolves the authoritative list of org IDs allowed for this query.
 * If the caller supplies an optional orgId filter to narrow results, we verify
 * server-side that it belongs to auth.tenantScopes — NEVER expanding scope.
 */
export function resolveAllowedOrgIds(
  auth: AuthContext,
  requestedOrgId?: string | number | null,
  onDenial?: () => void,
): string[] {
  if (auth.tenantScopes.length === 0) {
    onDenial?.();
    throw new AppError('FORBIDDEN', 'No authorized tenant scope is assigned to this principal.');
  }
  if (requestedOrgId === undefined || requestedOrgId === null) {
    return [...auth.tenantScopes];
  }
  const normalized = String(requestedOrgId).trim();
  if (!/^\d+$/.test(normalized)) {
    throw new AppError('INVALID_ARGUMENT', 'org_id must be a positive numeric organisation identifier.');
  }
  if (!auth.tenantScopes.includes(normalized)) {
    onDenial?.();
    throw new AppError('FORBIDDEN', 'Requested organisation is outside your authorized tenant scope.');
  }
  return [normalized];
}

export interface SignedTokenPayload {
  v: 1;
  op: string;
  sub: string;
  tsh: string;
  exp: number; // unix epoch seconds
  fh?: string; // filter hash
  data: Record<string, string | number | boolean | null>;
}

/**
 * Signs an opaque continuation cursor or short-lived confirmation token with HMAC-SHA256.
 * Bound strictly to (operation, principalId, tenantScopeHash, filterHash, expiry).
 * Cursors are continuation state ONLY — never authentication.
 */
export function signScopedToken(secret: string, payload: SignedTokenPayload): string {
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export function verifyScopedToken(
  secret: string,
  token: string,
  expected: {
    op: string;
    auth: AuthContext;
    filterHash?: string;
  },
  onDenial?: () => void,
): SignedTokenPayload {
  const parts = token.split('.');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new AppError('INVALID_ARGUMENT', 'Malformed cursor or confirmation token.');
  }
  const [body, sig] = parts;
  const expectedSig = createHmac('sha256', secret).update(body).digest('base64url');
  const sigBuf = Buffer.from(sig, 'utf8');
  const expBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expBuf.length || !timingSafeEqual(sigBuf, expBuf)) {
    onDenial?.();
    throw new AppError('FORBIDDEN', 'Token signature verification failed.');
  }

  let parsed: SignedTokenPayload;
  try {
    parsed = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as SignedTokenPayload;
  } catch {
    throw new AppError('INVALID_ARGUMENT', 'Malformed token payload.');
  }

  if (parsed.v !== 1 || typeof parsed.exp !== 'number') {
    throw new AppError('INVALID_ARGUMENT', 'Unsupported token format.');
  }
  if (Math.floor(Date.now() / 1000) > parsed.exp) {
    throw new AppError('INVALID_ARGUMENT', 'Token or pagination cursor has expired; restart the query or preview.');
  }
  if (parsed.op !== expected.op) {
    onDenial?.();
    throw new AppError('FORBIDDEN', 'Token is not valid for this operation.');
  }
  if (parsed.sub !== expected.auth.principalId) {
    onDenial?.();
    throw new AppError('FORBIDDEN', 'Token belongs to a different authenticated principal.');
  }
  if (parsed.tsh !== tenantScopeHash(expected.auth.tenantScopes)) {
    onDenial?.();
    throw new AppError('FORBIDDEN', 'Token belongs to a different tenant scope.');
  }
  if (expected.filterHash !== undefined && parsed.fh !== expected.filterHash) {
    throw new AppError('INVALID_ARGUMENT', 'Pagination cursor does not match the current query filters.');
  }
  return parsed;
}

export function hashCanonical(input: unknown): string {
  return createHash('sha256').update(stableStringify(input)).digest('hex');
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(',')}}`;
}
