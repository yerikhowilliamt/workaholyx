import {
  type ArgumentMetadata,
  BadRequestException,
  Injectable,
  type PipeTransform,
} from '@nestjs/common';
// Type-only: the contracts package has no runtime build yet, so nothing of it may reach dist.
import type { ErrorItem } from '@workaholyx/contracts';
import { z } from 'zod';

const VALIDATION_ERROR: ErrorItem['code'] = 'VALIDATION_ERROR';

/** The name each validated source carries at the start of a field path. */
const SOURCE_NAMES = { body: 'body', query: 'query', param: 'params' } as const;

/**
 * Thrown when a request's body, query or params fail their schema. `errors` holds one item per
 * failed field; the exception filter turns them into the envelope's `errors`.
 */
export class RequestValidationException extends BadRequestException {
  constructor(readonly errors: readonly ErrorItem[]) {
    super('Request validation failed');
  }
}

/**
 * Global pipe that validates body, query and params against the Zod schema the route declares
 * on the parameter, for example `@Body({ schema: createCardSchema })` or
 * `@Param('id', { schema: idSchema })`, and hands the parsed output to the handler.
 *
 * It fails closed: a body, query or param without a Zod schema is a programming error, so no
 * route receives unvalidated input. Custom parameters (from custom decorators) pass through
 * unchanged and may not declare a schema.
 */
@Injectable()
export class ZodValidationPipe implements PipeTransform {
  async transform(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
    const { type, data, schema } = metadata;
    const parameter = `${type} parameter${data === undefined ? '' : ` "${data}"`}`;

    if (type === 'custom') {
      if (schema !== undefined) {
        throw new Error(`A schema on a ${parameter} is not supported`);
      }
      return value;
    }
    if (!(schema instanceof z.ZodType)) {
      throw new Error(`The ${parameter} has no Zod schema; declare one with { schema }`);
    }

    const result = await schema.safeParseAsync(value);
    if (result.success) {
      return result.data;
    }
    const prefix = data === undefined ? [SOURCE_NAMES[type]] : [SOURCE_NAMES[type], data];
    throw new RequestValidationException(toErrorItems(result.error.issues, prefix));
  }
}

/** One item per failed field: the first issue on a path wins; each unrecognized key is a field. */
function toErrorItems(issues: readonly z.core.$ZodIssue[], prefix: readonly string[]): ErrorItem[] {
  const items = new Map<string, ErrorItem>();
  const add = (path: readonly PropertyKey[], message: string): void => {
    const field = [...prefix, ...path.map(String)].join('.');
    if (!items.has(field)) {
      items.set(field, { code: VALIDATION_ERROR, field, message });
    }
  };

  for (const issue of issues) {
    if (issue.code === 'unrecognized_keys') {
      for (const key of issue.keys) {
        add([...issue.path, key], 'Unrecognized key');
      }
    } else {
      // A custom refinement may set an empty message; an error item needs one.
      add(issue.path, issue.message || 'Invalid input');
    }
  }
  return [...items.values()];
}
