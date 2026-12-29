/**
 * Local helper to mint a short-lived HS256 Bearer JWT for testing `/console` and `/mcp`
 * when OAUTH_HS256_SECRET is configured in non-production environments.
 *
 * Usage:
 *   OAUTH_ISSUER="https://auth.example.com" \
 *   OAUTH_AUDIENCE="https://your-app.vercel.app/mcp" \
 *   OAUTH_HS256_SECRET="<your-secret>" \
 *   npm run mint-jwt -- --sub operator-1 --tenants 1001 --scopes orgs:read,contacts:read,orders:read,invoices:read,tickets:read,audit:read
 */
import { SignJWT } from 'jose';

function arg(flag: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && process.argv[idx + 1]) return process.argv[idx + 1];
  return fallback;
}

async function main(): Promise<void> {
  const issuer = arg('--iss', process.env.OAUTH_ISSUER);
  const audience = arg('--aud', process.env.OAUTH_AUDIENCE ?? process.env.MCP_RESOURCE_URL);
  const secret = process.env.OAUTH_HS256_SECRET;
  if (!issuer || !audience || !secret) {
    console.error('Required env vars: OAUTH_ISSUER, OAUTH_AUDIENCE (or MCP_RESOURCE_URL), OAUTH_HS256_SECRET.');
    process.exit(1);
  }

  const sub = arg('--sub', 'local-operator')!;
  const tenants = (arg('--tenants', '1001') ?? '1001')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const scopes = (
    arg('--scopes', 'orgs:read,contacts:read,orders:read,invoices:read,tickets:read,audit:read') ?? ''
  )
    .split(/[,\s]+/)
    .filter(Boolean)
    .join(' ');
  const ttl = arg('--ttl', '15m')!;

  const jwt = await new SignJWT({
    sub,
    tenant_ids: tenants,
    scope: scopes,
    actor_type: 'operator',
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuer(issuer)
    .setAudience(audience)
    .setIssuedAt()
    .setExpirationTime(ttl)
    .sign(new TextEncoder().encode(secret));

  process.stderr.write(`Minted HS256 test JWT for sub=${sub}, tenants=${tenants.join(',')}, ttl=${ttl}\n`);
  process.stdout.write(jwt + '\n');
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
