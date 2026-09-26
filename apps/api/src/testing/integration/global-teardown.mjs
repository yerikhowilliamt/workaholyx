// @ts-check
// Jest `integration` project global teardown; see ./harness-databases.mjs.
import { dropHarnessDatabases } from './harness-databases.mjs';

export default async function globalTeardown() {
  await dropHarnessDatabases();
}
