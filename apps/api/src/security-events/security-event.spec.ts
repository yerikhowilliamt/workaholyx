import { afterEach, describe, expect, it } from '@jest/globals';
import { Test, type TestingModule } from '@nestjs/testing';
import { Logger } from 'nestjs-pino';

import { ConfigModule, ENVIRONMENT } from '../config/config.module.js';
import { uuidv7 } from '../database/uuidv7.js';
import { LOG_DESTINATION, LoggingModule } from '../logging/logging.module.js';
import { at } from '../testing/present.js';
import { testEnvironment } from '../testing/environment.js';
import { LogCapture } from '../testing/logging/log-capture.js';
import {
  parseSecurityEvent,
  type SecurityEvent,
  SecurityEventSchemaError,
  securityEventSchema,
} from './security-event.js';
import { SecurityEventPublisher } from './security-event-publisher.js';
import { SecurityEventsModule } from './security-events.module.js';

const when = new Date('2026-10-03T08:00:00.000Z');

/** One valid event of each of the seven System Design §5.4.4 kinds. */
function oneOfEach(): SecurityEvent[] {
  const membership = {
    scopeId: uuidv7(),
    membershipId: uuidv7(),
    userId: uuidv7(),
    occurredAt: when,
  };
  return [
    { type: 'MEMBERSHIP_ENDED', scope: 'ORGANIZATION', ...membership },
    { type: 'MEMBERSHIP_DEACTIVATED', scope: 'WORKSPACE', ...membership },
    {
      type: 'REVIEWER_ELIGIBILITY_REVOKED',
      workspaceId: uuidv7(),
      userId: uuidv7(),
      occurredAt: when,
    },
    { type: 'PASSWORD_CHANGED', userId: uuidv7(), occurredAt: when },
    { type: 'PASSWORD_RESET', userId: uuidv7(), occurredAt: when },
    { type: 'GOOGLE_LINKED', userId: uuidv7(), googleIdentityId: uuidv7(), occurredAt: when },
    { type: 'SESSION_REVOKED', userId: uuidv7(), sessionIds: [uuidv7()], occurredAt: when },
  ];
}

describe('securityEventSchema', () => {
  it('accepts one event of each of the seven kinds', () => {
    const events = oneOfEach();
    expect(new Set(events.map((e) => e.type)).size).toBe(7);
    for (const event of events) expect(parseSecurityEvent(event)).toEqual(event);
  });

  it.each([
    ['a token', { token: 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG' }],
    ['a password hash', { passwordHash: '$argon2id$v=19$m=19456,t=3,p=1$c2FsdA$aGFzaA' }],
    ['an email address', { email: 'someone@example.test' }],
    ['a reason text', { reason: 'removed for cause' }],
  ])('rejects %s added to any event', (_label, extra) => {
    for (const event of oneOfEach()) {
      expect(securityEventSchema.safeParse({ ...event, ...extra }).success).toBe(false);
      expect(() => parseSecurityEvent({ ...event, ...extra })).toThrow(SecurityEventSchemaError);
    }
  });

  it('rejects an unknown type, a non-UUID identifier, a string time and an empty session list', () => {
    const userId = uuidv7();
    for (const invalid of [
      { type: 'ACCOUNT_DELETED', userId, occurredAt: when },
      { type: 'PASSWORD_CHANGED', userId: 'user-1', occurredAt: when },
      { type: 'PASSWORD_CHANGED', userId, occurredAt: when.toISOString() },
      { type: 'SESSION_REVOKED', userId, sessionIds: [], occurredAt: when },
    ]) {
      expect(securityEventSchema.safeParse(invalid).success).toBe(false);
    }
  });

  it('names paths and codes in its error, never the rejected value', () => {
    const secret = 'abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG';
    const event = { type: 'PASSWORD_RESET', userId: uuidv7(), occurredAt: when, token: secret };
    expect(() => parseSecurityEvent(event)).toThrow(/unrecognized_keys/);
    try {
      parseSecurityEvent({ ...event, userId: secret });
    } catch (error) {
      expect((error as Error).message).not.toContain(secret);
    }
  });
});

describe('LogSecurityEventPublisher (the local adapter)', () => {
  let moduleRef: TestingModule | undefined;

  afterEach(async () => {
    await moduleRef?.close();
    moduleRef = undefined;
  });

  it('writes one structured line per event with identifiers and ISO times only', async () => {
    const capture = new LogCapture();
    moduleRef = await Test.createTestingModule({
      imports: [ConfigModule, LoggingModule, SecurityEventsModule],
    })
      .overrideProvider(ENVIRONMENT)
      .useValue(testEnvironment({ logLevel: 'info' }))
      .overrideProvider(LOG_DESTINATION)
      .useValue(capture)
      .compile();
    moduleRef.useLogger(moduleRef.get(Logger));
    await moduleRef.init();

    const userId = uuidv7();
    const sessionIds = [uuidv7(), uuidv7()].sort();
    await moduleRef
      .get(SecurityEventPublisher)
      .publish({ type: 'SESSION_REVOKED', userId, sessionIds, occurredAt: when });

    const lines = capture.entries().filter((entry) => entry.msg === 'Security event');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ level: 'info' });
    expect(at(lines).securityEvent).toEqual({
      type: 'SESSION_REVOKED',
      userId,
      sessionIds,
      occurredAt: '2026-10-03T08:00:00.000Z',
    });
  });
});
