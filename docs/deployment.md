# Deployment Guide

## 1. Local Development (stdio MCP)

```bash
# 1. Generate local gitignored .env (never commit real secrets)
cp .env.example .env
# Populate DEMO_* passwords, DATABASE_READ_URL, CURSOR_SIGNING_SECRET (>=32 chars),
# LOCAL_STDIO_PRINCIPAL_ID, LOCAL_STDIO_TENANT_SCOPES, LOCAL_STDIO_PERMISSIONS.

# 2. Start PostgreSQL 17 fixture
docker compose --env-file .env -f demo/postgres/docker-compose.yml up -d --wait

# 3. Run automated read-only schema discovery
npm run discover

# 4. Build & run stdio MCP server
npm run build
node dist/src/index.js
```

Note: `stdout` is strictly reserved for MCP JSON-RPC frames. All structured JSON logs go to `stderr`.

### Client Configuration (MCP SDK v2 / 2026-07-28 compatible hosts)

Example MCP host config launching the compiled stdio server:

```json
{
  "mcpServers": {
    "customer-ops": {
      "command": "node",
      "args": ["/absolute/path/to/customer-ops-mcp/dist/src/index.js"],
      "env": {
        "DATABASE_READ_URL": "<inject from secret manager or local .env>",
        "MCP_WRITES_ENABLED": "false",
        "CURSOR_SIGNING_SECRET": "<32+ random chars from secret manager>",
        "LOCAL_STDIO_PRINCIPAL_ID": "local-operator",
        "LOCAL_STDIO_TENANT_SCOPES": "1001,1003,1004,1005",
        "LOCAL_STDIO_PERMISSIONS": "orgs:read,contacts:read,orders:read,invoices:read,tickets:read,audit:read"
      }
    }
  }
}
```

## 2. Remote Production Deployment (Streamable HTTP)

```bash
docker build -t customer-ops-mcp:1.0.0 .

docker run --rm \
  -p 127.0.0.1:3000:3000 \
  -e MCP_MODE=http \
  -e MCP_HTTP_HOST=0.0.0.0 \
  -e MCP_HTTP_PORT=3000 \
  -e MCP_RESOURCE_URL=https://mcp.customer.example/mcp \
  -e MCP_ALLOWED_HOSTS=mcp.customer.example \
  -e MCP_ALLOWED_ORIGINS=https://console.customer.example \
  -e OAUTH_ISSUER=https://auth.customer.example \
  -e OAUTH_AUDIENCE=https://mcp.customer.example/mcp \
  -e OAUTH_JWKS_URI=https://auth.customer.example/.well-known/jwks.json \
  -e DATABASE_READ_URL="<secret manager ref>" \
  -e CURSOR_SIGNING_SECRET="<secret manager ref>" \
  -e MCP_WRITES_ENABLED=false \
  customer-ops-mcp:1.0.0 node dist/src/http.js
```

### Operational Endpoints

| Path | Auth | Purpose |
| --- | --- | --- |
| `POST /mcp` | OAuth Bearer JWT (`iss`/`aud`/`exp`) | MCP Streamable HTTP endpoint (2026-07-28 + stateless 2025 fallback) |
| `GET /.well-known/oauth-protected-resource` | Public | RFC 9728 protected-resource metadata |
| `GET /healthz` | Public | Liveness probe |
| `GET /readyz` | Public | Readiness probe (pings read DB inside `BEGIN READ ONLY`) |
| `GET /metrics` | Internal network | Prometheus bounded-cardinality metrics |
| `GET /console` | Static shell; API requires Bearer JWT | Restrained operator Integration Console |

### TLS, Secrets, and Shutdown

- Terminate TLS 1.3 at your ingress/load balancer (or Cloud Run / ECS / Kubernetes Gateway) — never expose plain HTTP externally.
- Require `sslmode=verify-full` on `DATABASE_READ_URL` and `DATABASE_WRITE_URL` when connecting to managed PostgreSQL.
- Inject all secrets from your platform's secret manager (GCP Secret Manager, AWS Secrets Manager, HashiCorp Vault, Kubernetes External Secrets). Never bake `.env` into Docker images.
- The server handles `SIGINT`/`SIGTERM`, closes active MCP listeners, and drains PostgreSQL pools before exit.

## 3. Vercel Serverless Deployment

This repository includes a Web-Standard Vercel Node.js Function entrypoint ([`api/index.ts`](../api/index.ts)) and [`vercel.json`](../vercel.json) rewrites mapping `/`, `/console`, `/mcp`, `/api/mcp`, `/healthz`, `/readyz`, `/metrics`, and `/.well-known/oauth-protected-resource` to that shared function.

### Prerequisites

1. **Cloud-reachable PostgreSQL database** (Neon, Supabase, AWS RDS, or Cloud SQL with TLS `sslmode=verify-full`; Vercel serverless functions cannot reach a local Docker `127.0.0.1` Postgres container).
   - For demo/dev on a cloud Postgres instance, apply `demo/postgres/schema.sql`, `demo/postgres/seed.sql`, and least-privilege roles modeled on `ops/postgres/least-privilege-example.sql` (use a connection-pooler endpoint where offered).
2. **OAuth 2.0 / OIDC JWT verification** (`OAUTH_ISSUER`, `OAUTH_AUDIENCE`, and `OAUTH_JWKS_URI` or `OAUTH_HS256_SECRET`).

### Steps

1. Import `shyguy6479/customer-ops-mcp` in the Vercel Dashboard (or run `vercel deploy --prod` with `vercel` CLI).
2. Set the following **Environment Variables** in Vercel Project Settings (Production & Preview):
   - `DATABASE_READ_URL` *(cloud Postgres `mcp_read_role` DSN with TLS)*
   - `MCP_WRITES_ENABLED=false` *(keep false initially)*
   - `CURSOR_SIGNING_SECRET` *(32+ random characters)*
   - `OAUTH_ISSUER`
   - `OAUTH_AUDIENCE` *(e.g. `https://<your-project>.vercel.app/mcp`)*
   - `OAUTH_JWKS_URI` *(or `OAUTH_HS256_SECRET` for symmetric HS256 testing)*
   - Optional: `MCP_RESOURCE_URL`, `MCP_ALLOWED_HOSTS`, `MCP_ALLOWED_ORIGINS` (`VERCEL_URL` is automatically permitted when unset).
3. Disable Vercel Deployment Protection (or configure Protection Bypass for Automation) on `/mcp` and `/api/mcp` if external MCP clients connect directly with Bearer JWTs.
4. **Verify step by step after redeploy:**
   - `GET https://<your-project>.vercel.app/healthz` → `200` (`{ "status": "ok" }`)
   - `GET https://<your-project>.vercel.app/readyz` → `200` (`{ "status": "ready", "read_db": true }`). On `503`, `reason` and `detail` diagnose TLS certificate errors, auth failure, host reachability, or timeouts without exposing credentials.
   - `GET https://<your-project>.vercel.app/.well-known/oauth-protected-resource` → RFC 9728 metadata
   - **Mint a short-lived test JWT (if testing with `OAUTH_HS256_SECRET`):**
     ```bash
     OAUTH_ISSUER="https://auth.example.com" \
     OAUTH_AUDIENCE="https://<your-project>.vercel.app/mcp" \
     OAUTH_HS256_SECRET="<your-secret>" \
     npm run mint-jwt -- --sub operator-1 --tenants 1001
     ```
   - Open `https://<your-project>.vercel.app/console`, paste that JWT into **Load Session**, and inspect Overview / Schema / Tools / Tickets.
   - Connect MCP Inspector or an MCP client to `https://<your-project>.vercel.app/mcp` (or `/api/mcp`) with `Authorization: Bearer <JWT>`.

### Connecting a Real Customer PostgreSQL Database

- **`pg` v8 TLS note:** `node-postgres` treats `?sslmode=require` as `verify-full`. If your customer Postgres provider uses a custom/intermediate CA not in Node's trust store, supply `sslrootcert` or consult the provider's Node TLS guidance (or append `uselibpqcompat=true&sslmode=require` only when explicitly approved).
- **Schema mapping:** The query modules in `src/db/queries/` target the discovered schema (`public.org`, `public.customer_contacts`, `public.orders_legacy`, `public.invoice`, `public.tickets`, `public.ticket_events`). Before querying a different customer schema in production, run `npm run discover` against that database's read replica and align `src/db/queries/` and `src/domain/normalizers.ts` to the real tables, columns, and tenant keys.

> **Serverless caveat:** In-memory `/api/console/history`, `/metrics`, and `RateLimiter` state exist per warm function instance on Vercel. Committed write audits live durably in PostgreSQL (`integration_mcp.audit_event`), and structured JSON telemetry logs appear in Vercel Function Logs.

