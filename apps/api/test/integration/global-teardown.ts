// Integration test databases, step 3: drop the template and every worker database of this run.
import { PREFIX_ENV, quoteName, runDatabases, withAdmin } from './global-setup';

export default async function globalTeardown(): Promise<void> {
  // Unset when global setup failed before creating anything; it drops its own template on failure.
  const prefix = process.env[PREFIX_ENV];
  if (!prefix) return;

  await withAdmin(async (admin) => {
    for (const name of await runDatabases(admin, prefix)) {
      // FORCE ends sessions a crashed worker may have left open.
      await admin.query(`DROP DATABASE IF EXISTS ${quoteName(name)} WITH (FORCE)`);
    }
    const left = await runDatabases(admin, prefix);
    if (left.length > 0) {
      throw new Error(`Test databases were not dropped: ${left.join(', ')}`);
    }
  });
}
