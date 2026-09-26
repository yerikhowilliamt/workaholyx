// `setupFilesAfterEnv` module of the Jest `integration` project: every test
// starts on an empty database, whatever file or worker ran before it. Jest runs
// this module once per test file, so each file gets its own client.
import { afterAll, beforeEach } from '@jest/globals';

import { createWorkerClient, resetDatabase } from './database.js';

const client = createWorkerClient();

beforeEach(async () => {
  await resetDatabase(client);
});

afterAll(async () => {
  await client.$disconnect();
});
