import type { IncomingHttpHeaders } from 'node:http';
import {
  type CanActivate,
  type CustomDecorator,
  type ExecutionContext,
  Inject,
  Injectable,
  SetMetadata,
  type ValueProvider,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { CLIENT_VERSION_HEADER, MIN_CLIENT_VERSION } from '@workaholyx/contracts';
import { RequestValidationException } from '../validation/zod-validation.pipe';
import { ApiException } from './exception.filter';

/** The lowest client version whose commands are accepted; a provider so a test can raise it. */
export const MINIMUM_CLIENT_VERSION = Symbol('MINIMUM_CLIENT_VERSION');

export const minimumClientVersionProvider: ValueProvider<number> = {
  provide: MINIMUM_CLIENT_VERSION,
  useValue: MIN_CLIENT_VERSION,
};

const ALLOW_OUTDATED_CLIENT = 'workaholyx:allow-outdated-client';

/**
 * Marks a command that an outdated client may still send, so the guard ignores the header there
 * as on a read. Only reconciliation carries it: a client that is no longer supported reconciles
 * its unknown operations before it reloads (System Design §6.1, D-10).
 */
export const AllowOutdatedClient = (): CustomDecorator => SetMetadata(ALLOW_OUTDATED_CLIENT, true);

// Reads stay served to an outdated client, so it can still copy a draft (design.md §5.2,
// "Client outdated"); every other method is checked, so an unexpected one fails closed.
const READ_METHODS = new Set(['GET', 'HEAD']);
// No sign, point or leading zero. Node.js joins a repeated custom header ("1, 2"), which fails.
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

/**
 * Global, after the per-IP limits and before the session guard, `@Public()` routes included: a
 * command from a client below the minimum version is refused with 409 `CLIENT_OUTDATED`, signed
 * in or not and before any lookup (System Design §6.1). A missing header counts as current; a
 * header that is not a positive integer is 400 `VALIDATION_ERROR` on `headers.x-client-version`.
 * `GET`, `HEAD` and a route marked `@AllowOutdatedClient()` never read the header. The socket
 * handshake does not pass through guards.
 */
@Injectable()
export class ClientVersionGuard implements CanActivate {
  constructor(
    @Inject(MINIMUM_CLIENT_VERSION) private readonly minimum: number,
    private readonly reflector: Reflector,
  ) {}

  canActivate(context: ExecutionContext): boolean {
    // Other contexts are refused by OriginGuard; this guard has no rule for them.
    if (context.getType() !== 'http') return true;
    const { method, headers } = context
      .switchToHttp()
      .getRequest<{ method: string; headers: IncomingHttpHeaders }>();
    if (READ_METHODS.has(method)) return true;
    if (
      this.reflector.getAllAndOverride<boolean>(ALLOW_OUTDATED_CLIENT, [
        context.getHandler(),
        context.getClass(),
      ])
    ) {
      return true;
    }

    const value = headers[CLIENT_VERSION_HEADER];
    if (value === undefined) return true;
    const version = typeof value === 'string' && POSITIVE_INTEGER.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(version)) {
      throw new RequestValidationException([
        {
          code: 'VALIDATION_ERROR',
          field: `headers.${CLIENT_VERSION_HEADER}`,
          message: 'The client version must be a positive integer',
        },
      ]);
    }
    if (version < this.minimum) throw new ApiException('CLIENT_OUTDATED');
    return true;
  }
}
