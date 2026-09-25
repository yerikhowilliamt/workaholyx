// Drops and re-creates the spike's own databases (never any other database).
import { createClient, spikeDatabaseUrl } from './db.js';

const spikeUrl = new URL(spikeDatabaseUrl());
const name = spikeUrl.pathname.slice(1);
if (!/^workaholyx_spike$/.test(name)) {
  throw new Error('SPIKE_DATABASE_URL must name the database workaholyx_spike');
}

const maintenance = new URL(spikeUrl);
maintenance.pathname = '/postgres';
const admin = createClient(maintenance.toString());
try {
  for (const db of [name, `${name}_shadow`]) {
    await admin.$executeRawUnsafe(`DROP DATABASE IF EXISTS "${db}" WITH (FORCE)`);
    await admin.$executeRawUnsafe(`CREATE DATABASE "${db}"`);
  }
} finally {
  await admin.$disconnect();
}
console.log('Spike databases re-created.');
