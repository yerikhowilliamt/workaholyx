import { defineConfig } from 'prisma/config';

// B0.9 persistence spike only; the real schema and its config arrive in B0.10.
// The spike test creates both scratch databases and passes their URLs in; `prisma generate`
// (run by postinstall) needs neither, so a missing variable is not an error here.
// SPIKE_MIGRATIONS_PATH lets the test deploy the first migration on its own (capability 7).
export default defineConfig({
  schema: 'schema.prisma',
  migrations: { path: process.env.SPIKE_MIGRATIONS_PATH ?? 'migrations' },
  datasource: {
    url: process.env.SPIKE_DATABASE_URL,
    shadowDatabaseUrl: process.env.SPIKE_SHADOW_DATABASE_URL,
  },
});
