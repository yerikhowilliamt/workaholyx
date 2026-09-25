// @ts-check
// Prisma CLI configuration for the API and worker schema. Migrations and their
// conventions: prisma/migrations/README.md.
import { existsSync } from 'node:fs';
import process from 'node:process';
import { fileURLToPath, URL } from 'node:url';

import { defineConfig } from 'prisma/config';

// Same rule as `pnpm start`: the repository-root .env is optional and never
// overrides a variable that is already set.
const rootEnv = fileURLToPath(new URL('../../.env', import.meta.url));
if (existsSync(rootEnv)) {
  process.loadEnvFile(rootEnv);
}

const url = process.env.DATABASE_URL;

/** The shadow database used by `migrate dev` and `migrate diff`: `<database>_shadow`. */
function shadowUrl(/** @type {string} */ databaseUrl) {
  const shadow = new URL(databaseUrl);
  shadow.pathname = `${shadow.pathname}_shadow`;
  return shadow.toString();
}

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // `prisma generate` needs no database, so a missing DATABASE_URL only fails
  // the commands that connect.
  ...(url === undefined || url === ''
    ? {}
    : { datasource: { url, shadowDatabaseUrl: shadowUrl(url) } }),
});
