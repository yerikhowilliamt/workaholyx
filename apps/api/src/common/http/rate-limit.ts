import { isIP } from 'node:net';
import { performance } from 'node:perf_hooks';
import {
  type CallHandler,
  type CanActivate,
  type ExecutionContext,
  Global,
  Injectable,
  Module,
  type NestInterceptor,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { catchError, type Observable, throwError } from 'rxjs';
import { sessionOf } from '../../modules/identity/session.guard';
import { ApiLogger } from '../logging/logger.module';
import { ApiException } from './exception.filter';

// Rate limits (System Design §7.1): fixed windows in memory, per process, reset on restart.
// Each route's task sets its own values; none is set here. A limit is declared once, when its
// module loads: by its @RateLimit mark, or by declareRateLimit for a limit a service passes to
// consume(). A name declared with different values stops the application from starting.

/** At most this many windows; a new key on a full map evicts the oldest one. */
export const MAX_RATE_LIMIT_ENTRIES = 100_000;
/** Expired windows are swept on use, at most once per this interval: no timer to stop. */
export const RATE_LIMIT_SWEEP_INTERVAL_MS = 60_000;
/** The one shared key for a client address that is not an IP address (fails closed). */
export const INVALID_IP_KEY = 'invalid-ip';
/**
 * A key is at most this long, so the entry bound also bounds memory. A service whose key can be
 * longer (an email address) passes its SHA-256 digest, which also keeps the value out of memory.
 */
export const MAX_RATE_LIMIT_KEY_LENGTH = 64;

const RATE_LIMITS = 'workaholyx:rate-limits';
// No ':' in a name, so `${name}:${key}` never collides, whatever the key holds.
const RATE_LIMIT_NAME = /^[a-z][a-z0-9.-]*$/;

export interface RateLimitRule {
  /** One counter set per name; every use of a name must give the same values. */
  readonly name: string;
  readonly limit: number;
  readonly windowSeconds: number;
}

export interface RateLimitOptions extends RateLimitRule {
  /** `ip`: before the session guard, so 401 answers count. `account`: the signed-in user. */
  readonly by: 'ip' | 'account';
}

function checkRule({ name, limit, windowSeconds }: RateLimitRule): void {
  if (
    !RATE_LIMIT_NAME.test(name) ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(windowSeconds) ||
    windowSeconds < 1
  ) {
    throw new Error(`Invalid rate limit ${JSON.stringify(name)}`);
  }
}

// Every declared limit of this process, by name.
const declared = new Map<string, RateLimitRule>();

/**
 * Declares a limit and returns it. Call it when the module loads (@RateLimit does): the same
 * name with another limit or window throws here, at startup, not when a request arrives. The
 * same name with the same values is one limit, whose counters its users share.
 */
export function declareRateLimit(rule: RateLimitRule): RateLimitRule {
  checkRule(rule);
  const known = declared.get(rule.name);
  if (known === undefined) {
    const { name, limit, windowSeconds } = rule;
    const added = Object.freeze({ name, limit, windowSeconds });
    declared.set(name, added);
    return added;
  }
  if (known.limit !== rule.limit || known.windowSeconds !== rule.windowSeconds) {
    throw new Error(`Rate limit ${rule.name} is declared with different values`);
  }
  return known;
}

/** 429 RATE_LIMITED; carries the wait and the limit's name, never the key. */
export class RateLimitedException extends ApiException {
  constructor(
    readonly retryAfterSeconds: number,
    readonly limitName: string,
  ) {
    super('RATE_LIMITED');
  }
}

interface Window {
  count: number;
  readonly endsAt: number;
}

export class RateLimiter {
  private readonly windows = new Map<string, Window>();
  private readonly rules = new Map<string, RateLimitRule>();
  private nextSweepAt: number;

  /** `now` in milliseconds; monotonic by default, so a wall-clock jump moves no window. */
  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly maxEntries = MAX_RATE_LIMIT_ENTRIES,
  ) {
    this.nextSweepAt = now() + RATE_LIMIT_SWEEP_INTERVAL_MS;
  }

  /** Live windows, expired ones not yet swept included. */
  get size(): number {
    return this.windows.size;
  }

  /**
   * Counts one request for `key` under `name`, or throws RateLimitedException once `limit`
   * requests were counted in the window. The window starts at the key's first request; a
   * refused request is not counted and does not extend it. The key is 1 to
   * MAX_RATE_LIMIT_KEY_LENGTH characters (anything else is a programming error) and is never
   * logged.
   */
  consume(name: string, key: string, limit: number, windowSeconds: number): void {
    const rule = { name, limit, windowSeconds };
    // A declared limit decides; an undeclared name is checked against this limiter's first use.
    const known = declared.get(name) ?? this.rules.get(name);
    if (known === undefined) {
      checkRule(rule);
      this.rules.set(name, rule);
    } else if (known.limit !== limit || known.windowSeconds !== windowSeconds) {
      throw new Error(`Rate limit ${name} is used with different values`);
    }
    if (key.length < 1 || key.length > MAX_RATE_LIMIT_KEY_LENGTH) {
      throw new Error(`Rate limit ${name} is used with a key that is empty or too long`);
    }

    const now = this.now();
    if (now >= this.nextSweepAt) this.sweep(now);
    const id = `${name}:${key}`;
    let window = this.windows.get(id);
    if (window === undefined || now >= window.endsAt) {
      // Deleted and set again, so insertion order stays the order windows started.
      if (window !== undefined) this.windows.delete(id);
      else if (this.windows.size >= this.maxEntries) this.evictOldest();
      window = { count: 0, endsAt: now + windowSeconds * 1000 };
      this.windows.set(id, window);
    }
    if (window.count >= limit) {
      throw new RateLimitedException(Math.max(1, Math.ceil((window.endsAt - now) / 1000)), name);
    }
    window.count += 1;
  }

  private sweep(now: number): void {
    for (const [id, window] of this.windows) {
      if (now >= window.endsAt) this.windows.delete(id);
    }
    this.nextSweepAt = now + RATE_LIMIT_SWEEP_INTERVAL_MS;
  }

  // Evicting the oldest window resets one counter early; refusing new keys would let one
  // caller lock everyone out. No sweep here: it would scan a full map for every new key.
  private evictOldest(): void {
    const oldest = this.windows.keys().next();
    if (oldest.done !== true) this.windows.delete(oldest.value);
  }
}

/** The eight groups of a canonical IPv6 address (lower case, no leading zeros, hex only). */
function ipv6Groups(canonical: string): string[] {
  const [head = '', tail] = canonical.split('::');
  const left = head === '' ? [] : head.split(':');
  if (tail === undefined) return left;
  const right = tail === '' ? [] : tail.split(':');
  return [...left, ...Array<string>(8 - left.length - right.length).fill('0'), ...right];
}

/**
 * The per-IP key: an IPv4 address as is, an IPv4-mapped IPv6 address in any spelling as its
 * IPv4 form, any other IPv6 address as its /64 prefix (one client usually holds a whole /64),
 * and anything else (absent, malformed, a zone ID) as INVALID_IP_KEY.
 */
export function ipKey(address: string | undefined): string {
  if (address === undefined) return INVALID_IP_KEY;
  const version = isIP(address);
  if (version === 4) return address;
  if (version !== 6) return INVALID_IP_KEY;
  // The URL serializer gives one text form: lower case, zeros compressed, hex groups only.
  const host = URL.parse(`http://[${address}]`)?.hostname;
  if (host === undefined) return INVALID_IP_KEY;
  const groups = ipv6Groups(host.slice(1, -1));
  if (groups.slice(0, 5).every((group) => group === '0') && groups[5] === 'ffff') {
    const high = Number.parseInt(groups[6] ?? '0', 16);
    const low = Number.parseInt(groups[7] ?? '0', 16);
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
  }
  return `${groups.slice(0, 4).join(':')}::/64`;
}

/**
 * Limits a route or every route of a controller. Marks add up: a route can carry several (per
 * IP and per account), and a controller's marks apply together with its methods'.
 */
export function RateLimit(options: RateLimitOptions): ClassDecorator & MethodDecorator {
  declareRateLimit(options);
  const mark = Object.freeze({ ...options });
  const decorator = (target: object, _key?: string | symbol, descriptor?: PropertyDescriptor) => {
    const holder = (descriptor?.value as object | undefined) ?? target;
    const marks =
      (Reflect.getMetadata(RATE_LIMITS, holder) as RateLimitOptions[] | undefined) ?? [];
    Reflect.defineMetadata(RATE_LIMITS, [...marks, mark], holder);
  };
  return decorator;
}

function marksOf(
  reflector: Reflector,
  context: ExecutionContext,
  by: RateLimitOptions['by'],
): RateLimitOptions[] {
  const marks = reflector.getAllAndMerge<RateLimitOptions[]>(RATE_LIMITS, [
    context.getHandler(),
    context.getClass(),
  ]);
  return marks.filter((mark) => mark.by === by);
}

interface HeaderTarget {
  setHeader(name: string, value: string): unknown;
}

// The exception filter sets no header and knows no limit, so a refusal sets the 429's wait on
// the response here and writes the one log line that names the limit, never the key.
function onRefused(response: HeaderTarget, logger: ApiLogger, error: unknown): void {
  if (!(error instanceof RateLimitedException)) return;
  response.setHeader('Retry-After', String(error.retryAfterSeconds));
  logger.write(
    'warn',
    {
      event: 'rate_limit.refused',
      limit: error.limitName,
      retryAfterSeconds: error.retryAfterSeconds,
    },
    'Rate limit reached',
  );
}

function consumeAll(
  limiter: RateLimiter,
  marks: RateLimitOptions[],
  key: string,
  response: HeaderTarget,
  logger: ApiLogger,
): void {
  try {
    for (const mark of marks) limiter.consume(mark.name, key, mark.limit, mark.windowSeconds);
  } catch (error) {
    onRefused(response, logger, error);
    throw error;
  }
}

/** Global, after the origin guard and before the session guard: applies the per-IP marks. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RateLimiter,
    private readonly logger: ApiLogger,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return false;
    const marks = marksOf(this.reflector, context, 'ip');
    if (marks.length === 0) return true;
    const http = context.switchToHttp();
    const key = ipKey(http.getRequest<{ ip?: string }>().ip);
    consumeAll(this.limiter, marks, key, http.getResponse<HeaderTarget>(), this.logger);
    return true;
  }
}

/**
 * Global, after every guard and before body validation: applies the per-account marks (the
 * user ID, so every session of a user shares them), and sets Retry-After when a handler's
 * consume() call refuses.
 */
@Injectable()
export class RateLimitInterceptor implements NestInterceptor<unknown, unknown> {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RateLimiter,
    private readonly logger: ApiLogger,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler<unknown>): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const http = context.switchToHttp();
    const response = http.getResponse<HeaderTarget>();
    const marks = marksOf(this.reflector, context, 'account');
    if (marks.length > 0) {
      const session = sessionOf(http.getRequest<object>());
      if (session === undefined) {
        throw new Error('A per-account rate limit is used on a route without a session.');
      }
      consumeAll(this.limiter, marks, session.userId, response, this.logger);
    }
    return next.handle().pipe(
      catchError((error: unknown) => {
        onRefused(response, this.logger, error);
        return throwError(() => error);
      }),
    );
  }
}

/** One limiter per process; services inject RateLimiter to call consume(). */
@Global()
@Module({
  providers: [{ provide: RateLimiter, useFactory: () => new RateLimiter() }],
  exports: [RateLimiter],
})
export class RateLimitModule {}
