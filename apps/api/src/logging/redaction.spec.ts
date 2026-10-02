import { describe, expect, it } from '@jest/globals';

import { LogCapture } from '../testing/logging/log-capture.js';
import { isRedactedKey, REDACTED, REDACTED_BINARY } from './redaction.js';
import { createRootLogger } from './root-logger.js';

// Every sensitive value contains SENTINEL; none may reach the output.
const SENTINEL = 'SENTINEL';

/** One field per entry of the redaction list (B0.10 Scope), in the shapes logs meet them. */
function sensitiveObject(): Record<string, unknown> {
  return {
    password: `${SENTINEL}-password`,
    newPassword: `${SENTINEL}-new-password`,
    passwordHash: `${SENTINEL}-password-hash`,
    token: `${SENTINEL}-token`,
    session_token: `${SENTINEL}-session-token`,
    refreshToken: `${SENTINEL}-refresh-token`,
    clientSecret: `${SENTINEL}-client-secret`,
    // The emailed-token key set (B1.4): the variable and the Environment field.
    AUTH_TOKEN_KEYS: `1:${SENTINEL}-token-key`,
    authTokenKeys: { currentVersion: 1, keys: [[1, `${SENTINEL}-token-key-in-config`]] },
    headers: {
      Authorization: `Bearer ${SENTINEL}-authorization`,
      'proxy-authorization': `Basic ${SENTINEL}-proxy-authorization`,
      cookie: `sid=${SENTINEL}-cookie`,
      'Set-Cookie': [`sid=${SENTINEL}-set-cookie`],
      'x-csrf-token': `${SENTINEL}-csrf`,
      'x-api-key': `${SENTINEL}-api-key`,
    },
    comment: { id: 'comment-1', body: `${SENTINEL}-comment-body` },
    commentBody: `${SENTINEL}-comment-body-2`,
    card: {
      id: 'card-1',
      title: `${SENTINEL}-card-title`,
      description: `${SENTINEL}-card-description`,
      workSummary: `${SENTINEL}-work-summary`,
      revisionReason: `${SENTINEL}-revision-reason`,
    },
    cards: [{ id: 'card-2', cardTitle: `${SENTINEL}-card-title-in-array` }],
    dispute: {
      disputeReason: `${SENTINEL}-dispute-reason`,
      expectedOutcome: `${SENTINEL}-expected-outcome`,
      decisionReason: `${SENTINEL}-decision-reason`,
    },
    attachment: {
      id: 'attachment-1',
      fileContents: `${SENTINEL}-file-contents`,
      content: `${SENTINEL}-content`,
      bytes: Buffer.from(`${SENTINEL}-buffer`),
      chunk: new TextEncoder().encode(`${SENTINEL}-typed-array`),
    },
  };
}

function captureLogger(): { capture: LogCapture; logger: ReturnType<typeof createRootLogger> } {
  const capture = new LogCapture();
  return { capture, logger: createRootLogger('info', capture) };
}

describe('log redaction', () => {
  it('removes every redacted field from a logged object, at any depth', () => {
    const { capture, logger } = captureLogger();

    logger.info({ requestId: 'request-1', payload: sensitiveObject() }, 'test entry');

    expect(capture.raw()).not.toContain(SENTINEL);
    const [entry] = capture.entries();
    const payload = entry?.payload as Record<string, Record<string, unknown> | undefined>;
    expect(entry?.requestId).toBe('request-1');
    expect(payload.password).toBe(REDACTED);
    expect(payload.headers?.Authorization).toBe(REDACTED);
    expect(payload.comment).toBe(REDACTED);
    expect(payload.card).toMatchObject({ id: 'card-1', title: REDACTED, description: REDACTED });
    expect(payload.cards).toEqual([{ id: 'card-2', cardTitle: REDACTED }]);
    expect(payload.attachment).toMatchObject({
      id: 'attachment-1',
      fileContents: REDACTED,
      bytes: REDACTED_BINARY,
      chunk: REDACTED_BINARY,
    });
  });

  it('redacts child bindings, error properties and serialized errors', () => {
    const { capture, logger } = captureLogger();
    const error = Object.assign(new Error('write failed'), {
      token: `${SENTINEL}-error-token`,
      card: { title: `${SENTINEL}-error-card-title` },
    });

    logger
      .child({ session: { cookie: `${SENTINEL}-binding-cookie` } })
      .error({ err: error }, 'failed');
    logger.info({ cause: error }, 'nested error');
    logger.info({
      req: {
        method: 'GET',
        url: `/verify?token=${SENTINEL}-query`,
        headers: { cookie: `${SENTINEL}-req-cookie` },
      },
    });

    expect(capture.raw()).not.toContain(SENTINEL);
    const [failed, nested, request] = capture.entries();
    expect(failed?.err).toMatchObject({ type: 'Error', message: 'write failed', token: REDACTED });
    expect(nested?.cause).toMatchObject({ message: 'write failed', token: REDACTED });
    expect(request?.req).toEqual({ method: 'GET', path: '/verify' });
  });

  it('redacts binary data that pino serialized before redaction saw it', () => {
    const { capture, logger } = captureLogger();
    const bytes = Buffer.from(`${SENTINEL}-buffer`);
    const error = Object.assign(new Error('upload failed'), { payload: bytes });

    logger.child({ upload: bytes, chunk: new Uint8Array(bytes) }).info('child binding');
    logger.error({ err: error }, 'error property');

    // Binary serializes as numbers, so the sentinel check alone cannot see it.
    expect(capture.raw()).not.toContain([...bytes].join(','));
    expect(capture.raw()).not.toContain(SENTINEL);
    const [child, failed] = capture.entries();
    expect(child).toMatchObject({ upload: REDACTED_BINARY, chunk: REDACTED_BINARY });
    expect(failed?.err).toMatchObject({ message: 'upload failed', payload: REDACTED_BINARY });
  });

  it('redacts text columns logged under their ERD names', () => {
    const { capture, logger } = captureLogger();

    logger.info({
      card: { id: 'card-1', title: `${SENTINEL}-title`, description: `${SENTINEL}-description` },
      cardChange: {
        id: 'change-1',
        workSummary: `${SENTINEL}-work-summary`,
        reason: `${SENTINEL}-change-reason`,
      },
      dispute: {
        id: 'dispute-1',
        reason: `${SENTINEL}-dispute-reason`,
        expectedOutcome: `${SENTINEL}-expected-outcome`,
      },
      comment: { id: 'comment-1', body: `${SENTINEL}-comment-body` },
      rawHeaders: ['Authorization', `Bearer ${SENTINEL}-raw-authorization`],
    });

    expect(capture.raw()).not.toContain(SENTINEL);
    expect(capture.entries()[0]).toMatchObject({
      cardChange: { id: 'change-1', reason: REDACTED },
      dispute: { id: 'dispute-1', reason: REDACTED },
      rawHeaders: REDACTED,
    });
  });

  it('keeps identifiers, outcome codes and timing', () => {
    const { capture, logger } = captureLogger();

    logger.info({
      requestId: 'r-1',
      cardId: 'c-1',
      errorCode: 'NOT_FOUND',
      responseTime: 12,
      at: new Date(0),
      counts: { open: 2, done: 0 },
      steps: [3, 5],
    });

    expect(capture.entries()[0]).toMatchObject({
      requestId: 'r-1',
      cardId: 'c-1',
      errorCode: 'NOT_FOUND',
      responseTime: 12,
      at: '1970-01-01T00:00:00.000Z',
      counts: { open: 2, done: 0 },
      steps: [3, 5],
    });
  });

  it('survives circular references', () => {
    const { capture, logger } = captureLogger();
    const loop: Record<string, unknown> = { id: 'loop' };
    loop.self = loop;

    logger.info({ loop });

    expect(capture.entries()[0]?.loop).toEqual({ id: 'loop', self: '[Circular]' });
  });

  it.each([
    ['Password', true],
    ['x-auth-token', true],
    ['SET_COOKIE', true],
    ['scopeDescription', true],
    ['reason', true],
    ['cancellationReason', true],
    ['rawHeaders', true],
    ['AUTH_TOKEN_KEYS', true],
    ['authTokenKeys', true],
    ['requestId', false],
    ['cardId', false],
    ['statusCode', false],
    ['contentType', false],
  ])('classifies key %s as redacted: %s', (key, expected) => {
    expect(isRedactedKey(key)).toBe(expected);
  });
});
