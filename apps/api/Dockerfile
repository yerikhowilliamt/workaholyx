# syntax=docker/dockerfile:1
# API and worker image (B0.12). Build from the repository root:
#   docker build -f apps/api/Dockerfile -t workaholyx-api:<tag> .
# One image, two commands: `node dist/main.js` (default, HTTP API) and
# `node dist/worker.js` (worker; its healthcheck is `node dist/worker-healthcheck.js`).
#
# The image carries no secret and no .env file: DATABASE_URL, the S3 settings and
# the rest of the environment are injected when the container starts (System Design §8.2).
# Only production dependencies reach the runtime stage, so the Prisma CLI and the
# Studio/react packages it pulls in stay out (B0.4 handoff). That also means the
# image cannot run `prisma migrate deploy`; the migration executor is a DT1 decision.

# Node.js 24.21.0 (.nvmrc) on Debian trixie, pinned by digest. glibc rather than musl
# keeps prebuilt native binaries (Argon2 in B1) working.
ARG NODE_IMAGE=node:24.21.0-trixie-slim@sha256:8ec5d7557396cfe32d21c3f9c13072355ceab22b584578ca4bb28af31120cffe

FROM ${NODE_IMAGE} AS base
# Corepack activates the pnpm version pinned in `packageManager` (package.json).
RUN corepack enable
WORKDIR /app

# Full workspace install and build: contracts, Prisma client, API.
FROM base AS build
COPY . .
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
RUN pnpm --filter @workaholyx/api build

# Production dependencies only. Lifecycle scripts are off: the root `prepare` script
# runs husky, a devDependency that is not installed here.
# `--no-optional` is what keeps the Prisma CLI out: the lockfile lists `prisma` (and with
# it Studio, react and pglite) as an optional dependency of `@prisma/client`, so a plain
# `--prod` install still brings them. Any future dependency that ships its platform binary
# as an optionalDependency (for example a Rust-based Argon2 binding) would be skipped
# too; B1 must decide then, and the CI smoke test would show the missing module.
FROM base AS prod-deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY packages/contracts/package.json packages/contracts/package.json
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --prod --no-optional --frozen-lockfile --ignore-scripts --filter "@workaholyx/api..."

FROM base AS runtime
ENV NODE_ENV=production
COPY --from=prod-deps /app/node_modules ./node_modules
COPY --from=prod-deps /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=prod-deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY apps/api/package.json ./apps/api/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build /app/apps/api/dist ./apps/api/dist
COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist
USER node
WORKDIR /app/apps/api
CMD ["node", "dist/main.js"]
