// The integration project resets the worker's database before every test
// (./reset-between-tests.ts), so rows never carry over from one test to the next.
import { afterAll, describe, expect, it } from '@jest/globals';

import { uuidv7 } from '../../database/uuidv7.js';
import { createWorkerClient } from './database.js';

describe('integration database reset between tests', () => {
  const db = createWorkerClient();

  afterAll(async () => {
    await db.$disconnect();
  });

  it('commits a row in one test', async () => {
    await db.harnessCounter.create({ data: { id: uuidv7(), name: 'reset:carry' } });
    expect(await db.harnessCounter.count()).toBe(1);
  });

  it('starts the next test on an empty database', async () => {
    expect(await db.harnessCounter.count()).toBe(0);
  });
});
