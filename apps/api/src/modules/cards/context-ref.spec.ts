import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseEnvironment } from '../../common/config/config.module';
import type { TokenKeyRing } from '../../common/tokens/emailed-tokens';
import { ApiException } from '../../common/http/exception.filter';
import {
  checkContext,
  type CardContext,
  type CommentContext,
  type ExpectedContext,
  signContext,
} from './context-ref';

// Obviously fake keys: byte sequences, not secrets.
const KEY_1 = Buffer.alloc(32, 0x11);
const KEY_2 = Buffer.alloc(32, 0x22);

function ring(entries: [version: number, key: Buffer][]): TokenKeyRing {
  return parseEnvironment({
    DATABASE_URL: 'postgresql://test-user:fake-password-not-secret@127.0.0.1:55432/test',
    S3_REGION: 'us-east-1',
    S3_BUCKET_ATTACHMENTS: 'fake-attachments-bucket',
    S3_BUCKET_OPERATIONS: 'fake-operations-bucket',
    PUBLIC_ORIGIN: 'https://app.example.test',
    EMAILED_TOKEN_KEYS: entries
      .map(([version, key]) => `${String(version)}:${key.toString('base64url')}`)
      .join(','),
  }).emailedTokenKeys;
}

const ACTOR = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const OTHER_ACTOR = '0190a5f2-7c3b-7d4e-8f00-000000000002';
const CARD = '0190a5f2-7c3b-7d4e-8f00-000000000003';
const OTHER_CARD = '0190a5f2-7c3b-7d4e-8f00-000000000004';
const COMMENT = '0190a5f2-7c3b-7d4e-8f00-000000000005';
const ISSUED = new Date('2026-12-12T03:00:00.000Z');
const LIFETIME = 900;

const card: CardContext = {
  kind: 'CARD',
  actorId: ACTOR,
  cardId: CARD,
  version: 7,
  lastChangeSequence: 12n,
  issuedAt: ISSUED,
};
const comment: CommentContext = {
  ...card,
  kind: 'COMMENT',
  commentId: COMMENT,
  commentVersionNo: 3,
};
const expectCard: ExpectedContext = { kind: 'CARD', actorId: ACTOR, cardId: CARD, version: 7 };
const expectComment: ExpectedContext = {
  kind: 'COMMENT',
  actorId: ACTOR,
  cardId: CARD,
  commentId: COMMENT,
  version: 3,
};
const NOW = ISSUED.getTime() + 60_000;

function refusal(run: () => unknown): ApiException {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ApiException) return error;
    throw error;
  }
  throw new Error('Expected a refusal.');
}

/** A token signed the way signContext does, with the label and key a test chooses. */
function forge(label: string, key: Buffer, version: number, claims: object): string {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8');
  const signature = createHmac('sha256', key)
    .update(Buffer.from(`${label}\0`, 'ascii'))
    .update(payload)
    .digest();
  return `v${String(version)}.${payload.toString('base64url')}.${signature.toString('base64url')}`;
}

const claimsOf = (context: CardContext) => ({
  k: 'CARD',
  a: context.actorId,
  c: context.cardId,
  v: context.version,
  s: context.lastChangeSequence.toString(),
  t: context.issuedAt.getTime(),
});

describe('contextRef', () => {
  const keys = ring([[1, KEY_1]]);

  it('round trip: a card token and a comment token verify and give back the base of step 3', () => {
    expect(checkContext(keys, signContext(keys, card), expectCard, NOW, LIFETIME)).toEqual({
      version: 7,
      lastChangeSequence: 12n,
    });
    // System Design 4.8.2 "Write sets": for a comment, b and v are the comment's version, so the
    // verified version is the comment's number (3), never the card's (7) the token also holds.
    expect(checkContext(keys, signContext(keys, comment), expectComment, NOW, LIFETIME)).toEqual({
      version: 3,
      lastChangeSequence: 12n,
    });
  });

  it('changed byte: a token with one character changed in its claims or its signature is invalid', () => {
    const [head, body, signature] = signContext(keys, card).split('.') as [string, string, string];
    const flip = (text: string) => `${text.slice(0, -2)}${text.endsWith('AA') ? 'BB' : 'AA'}`;
    for (const token of [
      `${head}.${flip(body)}.${signature}`,
      `${head}.${body}.${flip(signature)}`,
      `${head}.${body}`,
      `${head}.${body}.${signature}.x`,
      `${head}.${body}.`,
      '',
      'not a token',
    ]) {
      expect(refusal(() => checkContext(keys, token, expectCard, NOW, LIFETIME)).code).toBe(
        'CONTEXT_INVALID',
      );
    }
  });

  it('changed byte: no other spelling of the claims or of the signature is accepted, whatever the last character', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
    const [head, body, signature] = signContext(keys, card).split('.') as [string, string, string];
    const respelled = (text: string) =>
      alphabet
        .split('')
        .filter((character) => character !== text.slice(-1))
        .map((character) => `${text.slice(0, -1)}${character}`);
    for (const token of [
      ...respelled(body).map((changed) => `${head}.${changed}.${signature}`),
      ...respelled(signature).map((changed) => `${head}.${body}.${changed}`),
    ]) {
      expect(refusal(() => checkContext(keys, token, expectCard, NOW, LIFETIME)).code).toBe(
        'CONTEXT_INVALID',
      );
    }
  });

  it('key version: a ring with two keys verifies tokens of both, and a token of an unknown or other key is invalid', () => {
    const both = ring([
      [1, KEY_1],
      [2, KEY_2],
    ]);
    const fromOne = signContext(keys, card);
    const fromTwo = signContext(ring([[2, KEY_2]]), card);
    expect(fromOne.startsWith('v1.')).toBe(true);
    expect(fromTwo.startsWith('v2.')).toBe(true);
    // The highest version signs; every version of the ring verifies (a rotation keeps live tokens).
    expect(signContext(both, card).startsWith('v2.')).toBe(true);
    for (const token of [fromOne, fromTwo]) {
      expect(checkContext(both, token, expectCard, NOW, LIFETIME).version).toBe(7);
    }
    // The ring without key 2 does not know a token of version 2.
    expect(refusal(() => checkContext(keys, fromTwo, expectCard, NOW, LIFETIME)).code).toBe(
      'CONTEXT_INVALID',
    );
    // A token that names version 2 but was signed by key 1 is forged.
    const named = forge('CONTEXT_REF', KEY_1, 2, claimsOf(card));
    expect(refusal(() => checkContext(both, named, expectCard, NOW, LIFETIME)).code).toBe(
      'CONTEXT_INVALID',
    );
  });

  it('purpose label: a signature made under another label is invalid', () => {
    expect(
      checkContext(keys, forge('CONTEXT_REF', KEY_1, 1, claimsOf(card)), expectCard, NOW, LIFETIME)
        .version,
    ).toBe(7);
    for (const label of ['EMAIL_VERIFICATION', 'CONTEXT_REF2', '']) {
      const token = forge(label, KEY_1, 1, claimsOf(card));
      expect(refusal(() => checkContext(keys, token, expectCard, NOW, LIFETIME)).code).toBe(
        'CONTEXT_INVALID',
      );
    }
  });

  it('compares the signature in constant time', () => {
    const source = readFileSync(join(__dirname, 'context-ref.ts'), 'utf8');
    expect(source).toContain('timingSafeEqual(presented, expected)');
    expect(source).not.toMatch(/presented\s*===|\.equals\(/);
  });

  it.each([
    ['another actor', { ...expectCard, actorId: OTHER_ACTOR }],
    ['another card', { ...expectCard, cardId: OTHER_CARD }],
    ['another version than the command names', { ...expectCard, version: 6 }],
    ['a comment command', expectComment],
  ])('refuses a card token for %s, naming body.contextRef', (_name, expected) => {
    const error = refusal(() =>
      checkContext(keys, signContext(keys, card), expected, NOW, LIFETIME),
    );
    expect([error.code, error.field]).toEqual(['CONTEXT_INVALID', 'body.contextRef']);
  });

  it.each([
    ['another comment', { ...expectComment, commentId: CARD }],
    ['another comment version', { ...expectComment, version: 2 }],
    ['another card', { ...expectComment, cardId: OTHER_CARD }],
    ['a card command', expectCard],
  ])('refuses a comment token for %s', (_name, expected) => {
    expect(
      refusal(() => checkContext(keys, signContext(keys, comment), expected, NOW, LIFETIME)).code,
    ).toBe('CONTEXT_INVALID');
  });

  it('refuses a token with a missing, unknown or malformed claim even when it is signed', () => {
    const good = claimsOf(card);
    for (const claims of [
      { ...good, x: 1 },
      { ...good, a: 'not-a-uuid' },
      { ...good, s: '-1' },
      { ...good, t: 'now' },
      { k: good.k },
    ]) {
      const token = forge('CONTEXT_REF', KEY_1, 1, claims);
      expect(refusal(() => checkContext(keys, token, expectCard, NOW, LIFETIME)).code).toBe(
        'CONTEXT_INVALID',
      );
    }
  });

  it('expires at the lifetime: still good a millisecond before, expired at the instant', () => {
    const token = signContext(keys, card);
    const at = (offsetMs: number) => ISSUED.getTime() + LIFETIME * 1000 + offsetMs;
    expect(checkContext(keys, token, expectCard, at(-1), LIFETIME).version).toBe(7);
    for (const nowMs of [at(0), at(1)]) {
      const error = refusal(() => checkContext(keys, token, expectCard, nowMs, LIFETIME));
      expect([error.code, error.field]).toEqual(['CONTEXT_EXPIRED', 'body.contextRef']);
    }
  });

  it('judges a forged token before its age', () => {
    const forged = `${signContext(keys, card).slice(0, -3)}AAA`;
    expect(
      refusal(() => checkContext(keys, forged, expectCard, ISSUED.getTime() + 10 ** 9, LIFETIME))
        .code,
    ).toBe('CONTEXT_INVALID');
  });
});
