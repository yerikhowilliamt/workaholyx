// B1.7 on real PostgreSQL with the B0.7 transaction helper: a security event
// is published only after COMMIT (never on rollback), and a publisher that
// fails is logged at error level without changing the committed outcome.
import { afterAll, afterEach, beforeAll, describe, expect, it } from '@jest/globals';
import { Test, type TestingModule } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';

import { ConfigModule, ENVIRONMENT } from '../config/config.module.js';
import type { PrismaClient } from '../database/prisma-client.js';
import { runInTransaction, type Transaction } from '../database/transaction.js';
import { uuidv7 } from '../database/uuidv7.js';
import { LOG_DESTINATION, LoggingModule } from '../logging/logging.module.js';
import { at } from '../testing/present.js';
import { Barrier } from '../testing/barrier.js';
import { testEnvironment } from '../testing/environment.js';
import { createWorkerClient } from '../testing/integration/database.js';
import { createUser } from '../testing/integration/identity-factories.js';
import { LogCapture } from '../testing/logging/log-capture.js';
import { CapturingSecurityEventPublisher } from '../testing/security-events/capturing-security-event-publisher.js';
import { type SecurityEvent, SecurityEventSchemaError } from './security-event.js';
import { SecurityEventPublisher } from './security-event-publisher.js';
import { SecurityEvents } from './security-events.service.js';
import { SecurityEventsModule } from './security-events.module.js';

let db: PrismaClient;
let observer: PrismaClient;
let moduleRef: TestingModule;
let events: SecurityEvents;
const publisher = new CapturingSecurityEventPublisher();
const capture = new LogCapture();

beforeAll(async () => {
  db = createWorkerClient();
  observer = createWorkerClient();
  moduleRef = await Test.createTestingModule({
    imports: [ConfigModule, LoggingModule, SecurityEventsModule],
  })
    .overrideProvider(ENVIRONMENT)
    .useValue(testEnvironment({ logLevel: 'debug' }))
    .overrideProvider(LOG_DESTINATION)
    .useValue(capture)
    .overrideProvider(SecurityEventPublisher)
    .useValue(publisher)
    .compile();
  moduleRef.useLogger(moduleRef.get(Logger));
  await moduleRef.init();
  events = moduleRef.get(SecurityEvents);
});

afterEach(() => {
  publisher.clear();
  capture.clear();
});

afterAll(async () => {
  await moduleRef.close();
  await db.$disconnect();
  await observer.$disconnect();
});

/** A command shaped like a real one: a write plus the event it publishes. */
async function changePassword(tx: Transaction, userId: string): Promise<SecurityEvent> {
  const rows = await tx.db.$queryRaw<{ updated_at: Date }[]>`
    UPDATE users SET name = 'Changed', updated_at = now() WHERE id = ${userId}::uuid
    RETURNING updated_at`;
  const event: SecurityEvent = {
    type: 'PASSWORD_CHANGED',
    userId,
    occurredAt: at(rows).updated_at,
  };
  events.publishAfterCommit(tx, event);
  return event;
}

async function nameOf(userId: string): Promise<string | undefined> {
  const rows = await observer.$queryRaw<{ name: string }[]>`
    SELECT name FROM users WHERE id = ${userId}::uuid`;
  return rows[0]?.name;
}

describe('SecurityEvents.publishAfterCommit', () => {
  it('publishes nothing when the transaction rolls back', async () => {
    const user = await createUser(db, { name: 'Before' });
    const failure = new Error('the command failed after registering its event');

    await expect(
      runInTransaction(db, async (tx) => {
        await changePassword(tx, user.id);
        throw failure;
      }),
    ).rejects.toBe(failure);

    expect(publisher.attempts).toBe(0);
    expect(await nameOf(user.id)).toBe('Before');
  });

  it('publishes the event once, only after COMMIT', async () => {
    const user = await createUser(db, { name: 'Before' });
    const barrier = new Barrier();
    let published: SecurityEvent | undefined;
    try {
      const command = barrier.track(
        runInTransaction(db, (tx) => changePassword(tx, user.id), {
          hooks: barrier.hooks({ beforeCommit: 'before-commit' }),
        }),
      );
      await barrier.reached('before-commit');
      // The work registered its event and returned; COMMIT has not run.
      expect(publisher.attempts).toBe(0);
      expect(await nameOf(user.id)).toBe('Before');

      barrier.release('before-commit');
      published = await command;
    } finally {
      barrier.releaseAll();
    }

    expect(await nameOf(user.id)).toBe('Changed');
    expect(publisher.events).toEqual([published]);
    expect(publisher.attempts).toBe(1);
  });

  it('keeps the committed outcome and logs at error level when the publisher fails', async () => {
    const user = await createUser(db, { name: 'Before' });
    publisher.failAll();

    const event = await runInTransaction(db, (tx) => changePassword(tx, user.id));

    expect(event.type).toBe('PASSWORD_CHANGED');
    expect(publisher.attempts).toBe(1);
    expect(await nameOf(user.id)).toBe('Changed');
    const line = await capture.waitFor(
      (entry) => entry.msg === 'Security event publish failed after commit',
    );
    expect(line).toMatchObject({
      level: 'error',
      eventType: 'PASSWORD_CHANGED',
      userId: user.id,
      errorName: 'FakePublishError',
    });
    // The error's message is never logged.
    expect(capture.raw()).not.toContain('journal unavailable');
  });

  it('fails the command inside its transaction when the event does not match its schema', async () => {
    const user = await createUser(db, { name: 'Before' });

    await expect(
      runInTransaction(db, async (tx) => {
        await tx.db.$executeRaw`UPDATE users SET name = 'Changed' WHERE id = ${user.id}::uuid`;
        events.publishAfterCommit(tx, {
          type: 'PASSWORD_RESET',
          userId: user.id,
          occurredAt: new Date(),
          passwordHash: 'not allowed',
        } as unknown as SecurityEvent);
      }),
    ).rejects.toBeInstanceOf(SecurityEventSchemaError);

    expect(await nameOf(user.id)).toBe('Before');
    expect(publisher.attempts).toBe(0);
  });

  it('accepts an identifier that is not a user row (events carry IDs, not foreign keys)', async () => {
    await runInTransaction(db, (tx) => {
      events.publishAfterCommit(tx, {
        type: 'SESSION_REVOKED',
        userId: uuidv7(),
        sessionIds: [uuidv7()],
        occurredAt: new Date(),
      });
      return Promise.resolve();
    });
    expect(publisher.events).toHaveLength(1);
  });
});
