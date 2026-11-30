# API and worker image (the runtime target) and the migration executor (the migrate target).
# Build from the repository root:
#   docker buildx build --platform linux/arm64 -f apps/api/Dockerfile -t workaholyx-api:<tag> .
#   docker buildx build --target migrate --platform linux/arm64 -f apps/api/Dockerfile -t workaholyx-migrate:<tag> .
# A build without --target builds the last stage, so runtime must stay the last stage.
#
# One image, two entrypoints (the API is the default command):
#   node dist/main.js     API
#   node dist/worker.js   worker; its Docker healthcheck is `test -n "$(find /tmp/workaholyx-worker-ready -mmin -0.5)"` (shell form)
# No HEALTHCHECK here, because the two processes need different ones; the run definition adds it.
# The worker writes its readiness file under /tmp, so a read-only root filesystem needs a tmpfs there.
#
# The runtime image cannot run `prisma migrate deploy`: install scripts are skipped in its stages, so
# the schema engine binary is never downloaded. Prisma 7 with the pg adapter needs no engine binary
# at runtime (the query compiler is WASM inside @prisma/client). The lockfile resolves @prisma/client
# with its optional prisma peer, so pnpm still installs the Prisma CLI packages here.
#
# The migrate image is the one migration executor: the same production dependencies, the schema
# engine for its target platform, prisma.config.ts, the schema and the migrations. It runs
# `prisma migrate deploy` as `node` against DATABASE_URL and has no other entrypoint.
#
# Node matches .nvmrc; the digest pins the multi-architecture index of node:24.22.1-trixie-slim.

ARG NODE_IMAGE=node:24.22.1-trixie-slim@sha256:43b9ba1142b8dcf33fa8f922ca1be85714adc444e0586c7cf7726daaeabc1bea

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
# "@workaholyx/api..." also installs the production dependencies of the workspace packages the API
# depends on, so packages/contracts/node_modules exists for the contracts build to resolve zod.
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
    pnpm install --frozen-lockfile --prod --ignore-scripts --filter "@workaholyx/api..."

# Migration executor dependencies: the production set above, a link to the Prisma CLI and the schema
# engine for the target platform. This stage and the next are built only with --target migrate.
FROM prod-deps AS migrate-deps
# Prisma's update check would send the CLI version, OS and command to checkpoint.prisma.io.
ENV CHECKPOINT_DISABLE=1
WORKDIR /app/apps/api
# The production install links only direct dependencies, so the Prisma CLI (a devDependency of the
# API) is reached as the peer that @prisma/client resolves, at the lockfile's version. The link lets
# prisma.config.ts import prisma/config. If the production install stops resolving that peer, this
# step fails.
# The engine comes from the @prisma/engines postinstall, the install script pnpm-workspace.yaml
# allows, run here on its own: it detects the platform (distribution, CPU, OpenSSL version) and
# downloads the matching schema engine with checksum verification. A failed download does not fail
# that script, so the checks after it fail the build instead: exactly one engine, every shared
# library found, and both the engine and the CLI report their versions.
RUN set -eu; \
    prisma_dir=$(node -p 'path.dirname(require.resolve("prisma/package.json", { paths: [path.dirname(require.resolve("@prisma/client/package.json"))] }))'); \
    ln -s "$prisma_dir" node_modules/prisma; \
    engines_dir=$(node -p 'path.dirname(require.resolve("@prisma/engines/package.json", { paths: [path.dirname(require.resolve("prisma/package.json"))] }))'); \
    node "$engines_dir/scripts/postinstall.js"; \
    set -- "$engines_dir"/schema-engine-*; \
    test "$#" -eq 1; \
    test -x "$1"; \
    ldd "$1"; \
    if ldd "$1" | grep -q 'not found'; then exit 1; fi; \
    "$1" --version; \
    node node_modules/prisma/build/index.js --version

FROM ${NODE_IMAGE} AS migrate
ENV CHECKPOINT_DISABLE=1
# prisma.config.ts resolves the schema, the migrations and the optional ../../.env from here.
WORKDIR /app/apps/api
COPY --from=migrate-deps /app/node_modules /app/node_modules
COPY --from=migrate-deps /app/apps/api/node_modules ./node_modules
COPY apps/api/package.json apps/api/prisma.config.ts ./
COPY apps/api/prisma ./prisma
USER node
CMD ["node", "node_modules/prisma/build/index.js", "migrate", "deploy"]

FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production
WORKDIR /app/apps/api
COPY --from=prod-deps /app/node_modules /app/node_modules
COPY --from=prod-deps /app/apps/api/node_modules ./node_modules
# The workspace link to the contracts package resolves to this folder, and the API loads the
# contracts build at runtime. Node resolves the link to its real path, so the build finds zod in
# the package's own node_modules, not in the API's.
COPY packages/contracts/package.json /app/packages/contracts/
COPY --from=prod-deps /app/packages/contracts/node_modules /app/packages/contracts/node_modules
COPY --from=build /app/packages/contracts/dist /app/packages/contracts/dist
COPY apps/api/package.json ./
COPY --from=build /app/apps/api/dist ./dist
USER node
EXPOSE 3000
CMD ["node", "dist/main.js"]
