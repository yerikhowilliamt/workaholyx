// The observed context a command carries (System Design §4.8.2, ADR-0003): what the actor saw when
// they read the card or the comment, signed so the server can trust it without storing it.
//
//   token = v<keyVersion>.<base64url(claims JSON)>.<base64url(HMAC-SHA256(K[v], "CONTEXT_REF" 0x00 JSON))>
//
// The key is the emailed-token key ring (EMAILED_TOKEN_KEYS), the purpose label keeps a token of
// either kind from standing for the other under one key, and every version of the ring verifies,
// so a rotation does not break a token that is still alive (its life is 15 minutes).
//
// The claims JSON is signed as sent, so no canonical form is needed. The format is permanent only
// for the token lifetime: a read stores no token, and a command recorded as a conflict keeps the one
// it carried on its objection as evidence, which nothing verifies again.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import type { AppConfig } from '../../common/config/config.module';
import type { TokenKeyRing } from '../../common/tokens/emailed-tokens';
import { ApiException } from '../../common/http/exception.filter';
import type { PolicyDb } from '../organizations/access';

const PURPOSE = Buffer.from('CONTEXT_REF\0', 'ascii');
const FIELD = 'body.contextRef';
const SEGMENT = /^[A-Za-z0-9_-]+$/;
const UUID = z.uuid();

/** What a card token says: the actor saw this card at this version and change sequence. */
export interface CardContext {
  readonly kind: 'CARD';
  readonly actorId: string;
  readonly cardId: string;
  readonly version: number;
  readonly lastChangeSequence: bigint;
  readonly issuedAt: Date;
}

/**
 * What a comment token says: the card's context plus the comment and the version number the actor
 * saw. A comment edit or delete is based on the comment's version (System Design §4.8.2).
 */
export interface CommentContext extends Omit<CardContext, 'kind'> {
  readonly kind: 'COMMENT';
  readonly commentId: string;
  readonly commentVersionNo: number;
}

export type ObservedContext = CardContext | CommentContext;

/**
 * The part of a verified token that step 3 uses: the changes recorded after
 * `lastChangeSequence` are the ones the actor did not see. Only `verifyContext` builds one, so a
 * command that reaches the staleness check has had its token checked.
 */
export interface VerifiedContext {
  /** The version the command named and the token confirms: the card's, or for a comment token the comment's. */
  readonly version: number;
  readonly lastChangeSequence: bigint;
}

const claimsSchema = z.strictObject({
  k: z.enum(['CARD', 'COMMENT']),
  a: UUID,
  c: UUID,
  v: z.number().int().nonnegative(),
  s: z.string().regex(/^\d{1,18}$/),
  t: z.number().int().positive(),
  m: UUID.optional(),
  n: z.number().int().positive().optional(),
});

function mac(ring: TokenKeyRing, version: number, payload: Buffer): Buffer | null {
  const entry = ring.keys.find((candidate) => candidate.version === version);
  if (entry === undefined) return null;
  return createHmac('sha256', entry.key).update(PURPOSE).update(payload).digest();
}

/** The token for `context`, signed with the current key. */
export function signContext(ring: TokenKeyRing, context: ObservedContext): string {
  const claims: z.input<typeof claimsSchema> = {
    k: context.kind,
    a: context.actorId,
    c: context.cardId,
    v: context.version,
    s: context.lastChangeSequence.toString(),
    t: context.issuedAt.getTime(),
    ...(context.kind === 'COMMENT' ? { m: context.commentId, n: context.commentVersionNo } : {}),
  };
  const payload = Buffer.from(JSON.stringify(claims), 'utf8');
  const signature = mac(ring, ring.currentVersion, payload);
  if (signature === null) throw new Error('The current key is not in the key ring.');
  return `v${String(ring.currentVersion)}.${payload.toString('base64url')}.${signature.toString('base64url')}`;
}

/** What a command says it is based on, to compare with what the token says. */
export type ExpectedContext =
  | {
      readonly kind: 'CARD';
      readonly actorId: string;
      readonly cardId: string;
      readonly version: number;
    }
  | {
      readonly kind: 'COMMENT';
      readonly actorId: string;
      readonly cardId: string;
      readonly commentId: string;
      readonly version: number;
    };

/**
 * The claims of `token` when it is well formed and signed by a key of the ring, else null. The
 * signature is compared in constant time (`timingSafeEqual`), so the time of an answer does not
 * say how many bytes of a forged one were right.
 */
function readClaims(ring: TokenKeyRing, token: string): z.output<typeof claimsSchema> | null {
  const parts = token.split('.');
  const [head, body, signature] = parts;
  if (parts.length !== 3 || head === undefined || body === undefined || signature === undefined) {
    return null;
  }
  const keyVersion = /^v([1-9]\d{0,8})$/.exec(head)?.[1];
  if (keyVersion === undefined || !SEGMENT.test(body) || !SEGMENT.test(signature)) return null;
  const payload = Buffer.from(body, 'base64url');
  const presented = Buffer.from(signature, 'base64url');
  // The spare bits of a last character decode to the same bytes: only the spelling the signer
  // wrote is a token, so one token has one text.
  if (payload.toString('base64url') !== body || presented.toString('base64url') !== signature) {
    return null;
  }
  const expected = mac(ring, Number(keyVersion), payload);
  if (expected === null) return null;
  if (presented.length !== expected.length || !timingSafeEqual(presented, expected)) return null;
  try {
    const parsed = claimsSchema.safeParse(JSON.parse(payload.toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/**
 * Checks `token` against what the command says (System Design §4.8.2): 400 CONTEXT_INVALID when
 * it is malformed, forged, signed by a key the ring does not hold, of another kind, actor, card or
 * comment, or based on another version than the command's; then 409 CONTEXT_EXPIRED when its issue
 * time plus `lifetimeSeconds` is not after `nowMs`. Both name `body.contextRef`.
 */
export function checkContext(
  ring: TokenKeyRing,
  token: string,
  expected: ExpectedContext,
  nowMs: number,
  lifetimeSeconds: number,
): VerifiedContext {
  const claims = readClaims(ring, token);
  const sameBase =
    claims !== null &&
    claims.k === expected.kind &&
    claims.a === expected.actorId &&
    claims.c === expected.cardId &&
    (expected.kind === 'CARD'
      ? claims.v === expected.version
      : claims.m === expected.commentId && claims.n === expected.version);
  if (claims === null || !sameBase) throw new ApiException('CONTEXT_INVALID', FIELD);
  if (claims.t + lifetimeSeconds * 1000 <= nowMs) throw new ApiException('CONTEXT_EXPIRED', FIELD);
  return { version: expected.version, lastChangeSequence: BigInt(claims.s) };
}

/**
 * `checkContext` against the database clock, which also stamped the token: `clock_timestamp()` is
 * read when the command's locks are held, so a command that waited for them is judged at the
 * moment it runs.
 */
export async function verifyContext(
  tx: PolicyDb,
  ring: TokenKeyRing,
  lifetimeSeconds: number,
  token: string,
  expected: ExpectedContext,
): Promise<VerifiedContext> {
  const [row] = await tx.$queryRaw<{ ms: number }[]>`
    SELECT (extract(epoch FROM clock_timestamp()) * 1000)::float8 AS ms`;
  if (row === undefined) throw new Error('clock_timestamp() returned no row.');
  return checkContext(ring, token, expected, row.ms, lifetimeSeconds);
}

/**
 * Verifies the context of a card command: `input.contextRef` must be a card token of `userId` for
 * `cardId` at `input.expectedVersion`. Called inside the command's receipt, after the caller's
 * authority is settled, so an unauthorized caller never learns anything from the token.
 */
export function verifyCardContext(
  tx: PolicyDb,
  config: AppConfig,
  userId: string,
  cardId: string,
  input: { readonly contextRef: string; readonly expectedVersion: number },
): Promise<VerifiedContext> {
  return verifyContext(
    tx,
    config.env.emailedTokenKeys,
    config.values.observedContextSeconds,
    input.contextRef,
    { kind: 'CARD', actorId: userId, cardId, version: input.expectedVersion },
  );
}

/** Verifies the context of a comment edit or delete: a comment token at `expectedVersionNo`. */
export function verifyCommentContext(
  tx: PolicyDb,
  config: AppConfig,
  userId: string,
  cardId: string,
  commentId: string,
  input: { readonly contextRef: string; readonly expectedVersionNo: number },
): Promise<VerifiedContext> {
  return verifyContext(
    tx,
    config.env.emailedTokenKeys,
    config.values.observedContextSeconds,
    input.contextRef,
    { kind: 'COMMENT', actorId: userId, cardId, commentId, version: input.expectedVersionNo },
  );
}
