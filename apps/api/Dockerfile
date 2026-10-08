# API and worker image. Build from the repository root:
#   docker buildx build --platform linux/arm64 -f apps/api/Dockerfile -t workaholyx-api:<tag> .
#
# One image, two entrypoints (the API is the default command):
#   node dist/main.js     API
#   node dist/worker.js   worker; its Docker healthcheck is `test -f /tmp/workaholyx-worker-ready`
# No HEALTHCHECK here, because the two processes need different ones; the run definition adds it.
# The worker writes its readiness file under /tmp, so a read-only root filesystem needs a tmpfs there.
#
# The image is not meant to run `prisma migrate deploy`: install scripts are skipped in the runtime
# stage, so the schema engine binary is never downloaded. Prisma 7 with the pg adapter needs no engine
# binary at runtime (the query compiler is WASM inside @prisma/client). The lockfile resolves
# @prisma/client with its optional prisma peer, so pnpm still installs the Prisma CLI packages here.
#
# Node matches .nvmrc; the digest pins the multi-architecture index of node:24.21.0-trixie-slim.

ARG NODE_IMAGE=node:24.21.0-trixie-slim@sha256:173f125896c3b47ddf056734c7ea789d04595a6a08769a8f78e0df642781fb66

# Build stage: compiles TypeScript and generates the Prisma client. The output does not depend on
# the CPU architecture, so it runs on the build platform and is shared by every target platform.
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS build
ENV HUSKY=0 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
# pnpm comes from the packageManager field of the root package.json.
RUN corepack enable

# The cache mounts keep the pnpm store and registry metadata between builds (a cold install
# fetches metadata for every package, which is slow on a slow link); they never enter the image.

# Manifests and everything the apps/api postinstall (prisma generate) reads, before the sources,
# so the install layer is reused until the lockfile, the schema or a tsconfig changes. The tsconfig
# files must be here: the generator reads them to choose the import extension of the generated
# client (.js, as tsc needs; without them it writes .ts and the compiled client cannot load).
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/api/package.json apps/api/prisma.config.ts apps/api/tsconfig.json apps/api/tsconfig.build.json apps/api/
COPY apps/api/prisma apps/api/prisma
COPY apps/api/spikes apps/api/spikes
RUN --mount=type=cache,id=workaholyx-pnpm-store,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=workaholyx-pnpm-metadata,target=/root/.cache/pnpm \
    pnpm install --frozen-lockfile

COPY packages/contracts packages/contracts
COPY apps/api/src apps/api/src
RUN pnpm --filter @workaholyx/api build

# Production dependencies, installed for the target platform so a native dependency would fail
# here and not in production. Install scripts are skipped: the runtime needs none (the Prisma
# client is already generated and compiled into dist).
FROM ${NODE_IMAGE} AS prod-deps
ENV HUSKY=0 \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY apps/api/package.json apps/api/
RUN --mount=type=cache,id=workaholyx-pnpm-store,target=/root/.local/share/pnpm/store \
    --mount=type=cache,id=workaholyx-pnpm-metadata,target=/root/.cache/pnpm \
    pnpm install --frozen-lockfile --prod --ignore-scripts --filter @workaholyx/api

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app/apps/api
COPY --from=prod-deps /app/node_modules /app/node_modules
COPY --from=prod-deps /app/apps/api/node_modules ./node_modules
# The workspace link to the contracts package resolves to this folder. The API imports it
# type-only, so no contracts code is loaded at runtime.
COPY packages/contracts/package.json /app/packages/contracts/
COPY apps/api/package.json ./
COPY --from=build /app/apps/api/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
