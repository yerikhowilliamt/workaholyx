// @ts-check
// Jest `integration` project global setup; see ./harness-databases.mjs.
import { createHarnessDatabases } from './harness-databases.mjs';

/** @param {{ maxWorkers: number }} globalConfig */
export default async function globalSetup(globalConfig) {
  // Worker IDs run from 1 to maxWorkers (1 when running in band).
  await createHarnessDatabases(Math.max(globalConfig.maxWorkers, 1));
}
