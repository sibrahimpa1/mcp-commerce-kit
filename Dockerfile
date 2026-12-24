# syntax=docker/dockerfile:1
# One image: the MCP server (OAuth, billing, partner API) + the built GTM dashboard.

FROM node:22-slim AS dashboard
WORKDIR /build/dashboard
COPY dashboard/package*.json ./
RUN npm ci
COPY dashboard/ ./
RUN npm run build

FROM node:22-slim AS server
WORKDIR /build/server
COPY server/package*.json ./
RUN npm ci
COPY server/ ./
# The assistant page shares the console's look and navigation.
COPY dashboard/src /build/dashboard/src
RUN npm run build && npm prune --omit=dev

FROM node:22-slim
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0 \
    DATABASE_PATH=/data/wattle.db \
    DASHBOARD_DIR=/app/dashboard \
    NODE_OPTIONS=--disable-warning=ExperimentalWarning
WORKDIR /app/server
COPY --from=server /build/server/node_modules ./node_modules
COPY --from=server /build/server/dist ./dist
COPY --from=server /build/server/dist-ui ./dist-ui
COPY --from=server /build/server/dist-host ./dist-host
COPY --from=server /build/server/package.json ./
COPY --from=dashboard /build/dashboard/dist /app/dashboard
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8787
HEALTHCHECK --interval=15s --timeout=3s CMD node -e "fetch('http://127.0.0.1:8787/readyz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "dist/src/index.js"]
