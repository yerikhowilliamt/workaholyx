# Error Log: ERR-015 — A production-only install still brings the Prisma CLI, Studio and react

**Date:** 2026-09-29
**Context:** Phase B0, task B0.12 (API image), `apps/api/Dockerfile`
**Severity:** Minor

## 1. Symptom

The first API image was built with `pnpm install --prod --frozen-lockfile`. `prisma` is a devDependency of `apps/api`, yet the runtime image held it, and the B0.4 note said to keep it out:

```
/app/node_modules/.pnpm: prisma@7.10.0_…, @prisma+studio-core@0.33.0_…, react@19.3.0, react-dom@19.3.0,
@electric-sql+pglite@0.4.3, typescript@6.0.3 …   (297 package folders, 387 MB in /app)
```

## 2. Root Cause

`@prisma/client` declares `prisma` and `typescript` as optional peer dependencies. With `autoInstallPeers: true`, pnpm resolved them in the lockfile as `optionalDependencies` of `@prisma/client` (see the `@prisma/client@7.10.0(prisma@…)` snapshot in `pnpm-lock.yaml`). `--prod` drops devDependencies of the importers, but `@prisma/client` is a production dependency, so its optional dependencies, and the whole CLI tree below them, stay.

## 3. How It Was Found

The plan assumed a devDependency stays out of a `--prod` install. Listing `/app/node_modules/.pnpm` in the built image, which the B0.12 check for the B0.4 note requires, showed the packages.

## 4. Fix Applied

`apps/api/Dockerfile` installs with `--prod --no-optional`. In a scratch copy this gave 162 package folders and none of the Prisma CLI, Studio, react, pglite or TypeScript. The image is 115 MB per platform. The `image` job also fails if any of those packages appears in the runtime image.

## 5. Lesson Learned

`--prod` removes devDependencies, not everything that only development needs. A production dependency can pull a development tool through an optional peer. Check the built artifact's contents; do not reason from `package.json`.

## 6. Prevention

- CI's "Image contents" step fails when `prisma@`, `react@`, `react-dom@`, `typescript@`, `jest@`, `ts-jest@`, `@prisma+studio-core` or `@electric-sql` is in the runtime image.
- Trade-off recorded in the Dockerfile: `--no-optional` also skips a future dependency that ships its platform binary as an optionalDependency (for example a Rust-based Argon2 binding). B1 must choose then, either a binding that ships its binary as a regular dependency or a `pnpm-workspace.yaml` `overrides` entry that removes only `@prisma/client`'s optional `prisma` (a dependency-graph change that needs approval, gate 1). The CI smoke test would show the missing module.
