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
