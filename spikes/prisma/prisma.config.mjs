// @ts-check
// B0.4 persistence spike only. The databases are the spike's own
// (`workaholyx_spike` and `workaholyx_spike_shadow`), never the application's.
import { URL } from 'node:url';

import { defineConfig, env } from 'prisma/config';

const url = env('SPIKE_DATABASE_URL');
const shadow = new URL(url);
shadow.pathname = `${shadow.pathname}_shadow`;

export default defineConfig({
  schema: 'prisma/schema.prisma',
  migrations: { path: 'prisma/migrations' },
  // The shadow database is needed by `prisma migrate diff --from-migrations`.
  datasource: { url, shadowDatabaseUrl: shadow.toString() },
});
