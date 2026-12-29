import { randomUUID } from 'node:crypto';
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose';
import type { AppConfig } from '../config.js';
import { AppError } from '../errors.js';
import { isKnownPermission, type Permission } from './permissions.js';

export type AuthMethod = 'stdio_env' | 'oauth_bearer';

export interface AuthContext {
  principalId: string;
  actorType: 'operator' | 'service' | 'user';
  tenantScopes: readonly string[]; // authoritative numeric orgid strings
  permissions: readonly Permission[];
  authMethod: AuthMethod;
  requestId: string;
  traceId: string;
}

/**
 * Builds AuthContext for local stdio transport strictly from environment policy.
 * Local stdio does NOT run an HTTP OAuth flow per MCP 2026-07-28 guidance.
 * Never trusts actor_id, roles, permissions, or tenant_id from model tool arguments.
 */
export function buildStdioAuthContext(
  config: AppConfig,
  traceId?: string,
  requestId?: string,
): AuthContext {
  const { principalId, tenantScopes, permissions } = config.localStdio;
  if (!principalId) {
    throw new AppError(
      'FORBIDDEN',
      'Local stdio principal policy is not configured (LOCAL_STDIO_PRINCIPAL_ID is empty).',
    );
  }
  if (tenantScopes.length === 0) {
    throw new AppError(
      'FORBIDDEN',
      'Local stdio tenant policy is not configured (LOCAL_STDIO_TENANT_SCOPES is empty).',
    );
  }
  return {
    principalId,
    actorType: 'operator',
    tenantScopes: Object.freeze([...tenantScopes]),
    permissions: Object.freeze([...permissions]),
    authMethod: 'stdio_env',
    requestId: requestId ?? randomUUID(),
    traceId: traceId ?? randomUUID(),
  };
}

export interface BearerVerifier {
  verifyToken(token: string, requestId?: string, traceId?: string): Promise<AuthContext>;
}

/**
 * Creates a JWT/OAuth2 protected-resource-server verifier enforcing:
 * - signature verification (JWKS asymmetric keys or configured HS256 secret)
 * - issuer check (`iss`)
 * - audience / resource binding (`aud`)
 * - expiry (`exp`) and optional `nbf`
 * - explicit server-side mapping from token claims to tenantScopes and permissions
 *
 * Performs NO token passthrough to downstream systems.
 */
export function createBearerVerifier(config: AppConfig['http']): BearerVerifier {
  const { oauthIssuer, oauthAudience, oauthJwksUri, oauthHs256Secret, resourceUrl } = config;
  const expectedAudience = oauthAudience ?? resourceUrl;
  if (!oauthIssuer || !expectedAudience) {
    throw new Error('Remote HTTP mode requires OAUTH_ISSUER and OAUTH_AUDIENCE (or MCP_RESOURCE_URL).');
  }
  if (!oauthJwksUri && !oauthHs256Secret) {
    throw new Error('Remote HTTP mode requires either OAUTH_JWKS_URI or OAUTH_HS256_SECRET.');
  }

  const jwks = oauthJwksUri ? createRemoteJWKSet(new URL(oauthJwksUri)) : null;
  const hsKey = oauthHs256Secret ? new TextEncoder().encode(oauthHs256Secret) : null;

  return {
    async verifyToken(token: string, requestId?: string, traceId?: string): Promise<AuthContext> {
      let payload: JWTPayload;
      try {
        const result = jwks
          ? await jwtVerify(token, jwks, {
              issuer: oauthIssuer,
              audience: expectedAudience,
              algorithms: ['RS256', 'ES256', 'EdDSA'],
            })
          : await jwtVerify(token, hsKey!, {
              issuer: oauthIssuer,
              audience: expectedAudience,
              algorithms: ['HS256'],
            });
        payload = result.payload;
      } catch {
        throw new AppError('FORBIDDEN', 'Invalid, expired, or mis-scoped access token.');
      }

      const sub = typeof payload.sub === 'string' && payload.sub.trim() ? payload.sub.trim() : null;
      if (!sub) {
        throw new AppError('FORBIDDEN', 'Access token is missing a valid subject claim.');
      }

      // Extract tenant scopes strictly from signed server-issued claim
      const rawTenants = payload.tenant_ids ?? payload.org_ids;
      const tenantScopes: string[] = [];
      if (Array.isArray(rawTenants)) {
        for (const t of rawTenants) {
          const s = String(t).trim();
          if (/^\d+$/.test(s)) tenantScopes.push(s);
        }
      }
      if (tenantScopes.length === 0) {
        throw new AppError('FORBIDDEN', 'Access token carries no authorized tenant scope.');
      }

      // Map OAuth `scope` string (space-delimited) or `permissions` array to known permissions
      const perms = new Set<Permission>();
      if (typeof payload.scope === 'string') {
        for (const part of payload.scope.split(/\s+/)) {
          if (isKnownPermission(part)) perms.add(part);
        }
      }
      if (Array.isArray(payload.permissions)) {
        for (const part of payload.permissions) {
          if (typeof part === 'string' && isKnownPermission(part)) perms.add(part);
        }
      }

      const actorType =
        payload.actor_type === 'service' || payload.actor_type === 'operator'
          ? payload.actor_type
          : 'user';

      return {
        principalId: sub,
        actorType,
        tenantScopes: Object.freeze(Array.from(new Set(tenantScopes)).sort()),
        permissions: Object.freeze(Array.from(perms).sort()),
        authMethod: 'oauth_bearer',
        requestId: requestId ?? randomUUID(),
        traceId: traceId ?? randomUUID(),
      };
    },
  };
}
