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
import { ApiException } from './exception.filter';

// Rate limits (System Design §7.1): fixed windows in memory, per process, reset on restart.
// Each route's task sets its own values; none is set here.

/** At most this many windows; a new key on a full map evicts the oldest one. */
export const MAX_RATE_LIMIT_ENTRIES = 100_000;
/** Expired windows are swept on use, at most once per this interval: no timer to stop. */
export const RATE_LIMIT_SWEEP_INTERVAL_MS = 60_000;
/** The one shared key for a client address that is not an IP address (fails closed). */
export const INVALID_IP_KEY = 'invalid-ip';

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

/** 429 RATE_LIMITED; carries only the wait, never the name or the key. */
export class RateLimitedException extends ApiException {
  constructor(readonly retryAfterSeconds: number) {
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
   * refused request is not counted and does not extend it. The key is never logged.
   */
  consume(name: string, key: string, limit: number, windowSeconds: number): void {
    const rule = { name, limit, windowSeconds };
    const known = this.rules.get(name);
    if (known === undefined) {
      checkRule(rule);
      this.rules.set(name, rule);
    } else if (known.limit !== limit || known.windowSeconds !== windowSeconds) {
      throw new Error(`Rate limit ${name} is used with different values`);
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
      throw new RateLimitedException(Math.max(1, Math.ceil((window.endsAt - now) / 1000)));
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
  checkRule(options);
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

// The exception filter sets no header, so the 429's wait is set on the response here.
function setRetryAfter(response: HeaderTarget, error: unknown): void {
  if (error instanceof RateLimitedException) {
    response.setHeader('Retry-After', String(error.retryAfterSeconds));
  }
}

function consumeAll(
  limiter: RateLimiter,
  marks: RateLimitOptions[],
  key: string,
  response: HeaderTarget,
): void {
  try {
    for (const mark of marks) limiter.consume(mark.name, key, mark.limit, mark.windowSeconds);
  } catch (error) {
    setRetryAfter(response, error);
    throw error;
  }
}

/** Global, after the origin guard and before the session guard: applies the per-IP marks. */
@Injectable()
export class RateLimitGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly limiter: RateLimiter,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    if (context.getType() !== 'http') return false;
    const marks = marksOf(this.reflector, context, 'ip');
    if (marks.length === 0) return true;
    const http = context.switchToHttp();
    const key = ipKey(http.getRequest<{ ip?: string }>().ip);
    consumeAll(this.limiter, marks, key, http.getResponse<HeaderTarget>());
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
      consumeAll(this.limiter, marks, session.userId, response);
    }
    return next.handle().pipe(
      catchError((error: unknown) => {
        setRetryAfter(response, error);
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
