FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
COPY scripts ./scripts
RUN npm run build

FROM node:22-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app
RUN addgroup -S mcp && adduser -S -G mcp mcp
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=builder /app/dist ./dist
COPY --chown=mcp:mcp public ./public
COPY --chown=mcp:mcp docs/schema-facts.json ./docs/schema-facts.json
USER mcp

# Default command runs stdio transport. Override CMD to ["node", "dist/src/http.js"] for HTTP mode.
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "if (process.env.MCP_MODE === 'http') { fetch('http://127.0.0.1:' + (process.env.MCP_HTTP_PORT || 3000) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1)); } else { process.exit(0); }"

CMD ["node", "dist/src/index.js"]
