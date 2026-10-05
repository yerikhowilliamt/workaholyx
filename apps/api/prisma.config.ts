import { existsSync } from 'node:fs';
import { defineConfig } from 'prisma/config';

// Prisma 7 does not load .env files. Load the repository root .env like `start` does;
// variables already set in the environment win, and a missing file is not an error.
// The path is relative to apps/api, where every prisma command runs.
const rootEnvFile = '../../.env';
if (existsSync(rootEnvFile)) {
  process.loadEnvFile(rootEnvFile);
}

// DATABASE_URL is read here, not with prisma's env() helper: `prisma generate` (postinstall)
// needs no database, so a missing variable must only fail the commands that connect.
export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  datasource: { url: process.env.DATABASE_URL },
});
