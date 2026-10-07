import {
  type CallHandler,
  type ExecutionContext,
  Injectable,
  type NestInterceptor,
  StreamableFile,
} from '@nestjs/common';
import type { CursorMeta, PaginatedEnvelope, SuccessEnvelope } from '@workaholyx/contracts';
import { map, type Observable } from 'rxjs';

const CURSOR_PAGE = Symbol('cursor page');

interface CursorPage<T> {
  readonly [CURSOR_PAGE]: true;
  readonly items: T[];
  readonly meta: CursorMeta;
}

/** List handlers return this marker with application DTOs, never ORM records. */
export function cursorPage<T>(items: T[], meta: CursorMeta): CursorPage<T> {
  if (
    !Array.isArray(items) ||
    !Number.isInteger(meta.limit) ||
    meta.limit <= 0 ||
    (meta.nextCursor !== null && meta.nextCursor.length === 0) ||
    meta.hasMore !== (meta.nextCursor !== null)
  ) {
    throw new Error('Invalid cursor page');
  }
  return {
    [CURSOR_PAGE]: true,
    items,
    meta: { nextCursor: meta.nextCursor, hasMore: meta.hasMore, limit: meta.limit },
  };
}

function isCursorPage(value: unknown): value is CursorPage<unknown> {
  return typeof value === 'object' && value !== null && CURSOR_PAGE in value;
}

function carriesEnvelope(value: unknown): boolean {
  return (
    typeof value === 'object' &&
    value !== null &&
    ['data', 'errors', 'code', 'status'].every((key) => Object.hasOwn(value, key))
  );
}

/** Owns the HTTP envelope; socket events and file downloads keep their transport format. */
@Injectable()
export class EnvelopeInterceptor implements NestInterceptor<unknown, unknown> {
  intercept(context: ExecutionContext, next: CallHandler<unknown>): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();

    const response = context.switchToHttp().getResponse<{ statusCode: number }>();
    return next.handle().pipe(
      map((result: unknown) => {
        if (result instanceof StreamableFile) return result;
        if (carriesEnvelope(result)) {
          throw new Error('Handlers must return data rather than an envelope');
        }
        const status = response.statusCode;
        if (isCursorPage(result)) {
          return {
            data: result.items,
            meta: result.meta,
            errors: null,
            code: 'OK',
            status,
          } satisfies PaginatedEnvelope<unknown>;
        }
        return {
          data: result === undefined ? null : result,
          errors: null,
          code: 'OK',
          status,
        } satisfies SuccessEnvelope<unknown>;
      }),
    );
  }
}
