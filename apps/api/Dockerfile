# syntax=docker/dockerfile:1.7
#
# The origin API image. Build from the REPO ROOT:
#
#   docker build -f apps/api/Dockerfile -t urlgen-api .
#
# Two stages. The first installs the workspace and bundles each entry point into a
# single ES module (apps/api/scripts/bundle.ts). The second is Node and those
# bundles — no node_modules, no TypeScript, no package manager — so what ships is
# exactly what runs. One image serves every role; the command picks it:
#
#   node dist/server.mjs              the HTTP API (default)
#   node dist/consumer.mjs            the Redis → ClickHouse click flusher
#   node dist/rescan.mjs              the Safe Browsing re-scan job
#   node dist/clickhouse-schema.mjs   applies schema.sql (idempotent)
#
# No secret is ever an ARG or ENV here: build args are recorded in the image
# history. Configuration arrives at runtime from the environment.

ARG NODE_VERSION=24.15.0

FROM node:${NODE_VERSION}-alpine AS build
WORKDIR /repo
RUN npm install --global pnpm@11.18.0

# Manifests first, so the dependency layer is reused until a lockfile changes.
COPY pnpm-workspace.yaml package.json pnpm-lock.yaml .npmrc ./
COPY packages/config/package.json packages/config/
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
RUN pnpm install --frozen-lockfile --filter "@urlgen/api..."

COPY packages/config packages/config
COPY packages/shared packages/shared
COPY apps/api apps/api
RUN pnpm --filter @urlgen/api bundle

FROM node:${NODE_VERSION}-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

COPY --from=build --chown=root:root /repo/apps/api/dist ./dist
COPY --chown=root:root infra/clickhouse/schema.sql ./schema.sql

# Root owns the files, the process runs as `node`: the app cannot rewrite itself.
USER node
EXPOSE 3001
CMD ["node", "--enable-source-maps", "dist/server.mjs"]
