import { type ArgumentMetadata, Injectable, type PipeTransform } from '@nestjs/common';
import type { FieldIssue } from '@workaholyx/contracts';

import { MissingSchemaError, RequestValidationError } from './request-validation.error.js';
import { schemaOf } from './schema-dto.js';

/**
 * Global pipe (System Design §4.3: validate input at runtime). Every `@Body()`
 * and `@Param()` parameter must be typed with a `schemaDto` class and receives
 * the parsed value, never the raw input; unknown keys are stripped by the
 * schema. A body or params parameter without a schema, or a single-field
 * `@Param('id')`/`@Body('x')`, fails closed with HTTP 500. Other parameter
 * kinds (query, custom decorators) are not validated yet, so one typed with a
 * `schemaDto` class also fails closed instead of reaching the handler with an
 * unvalidated value its type claims is parsed; untyped ones pass through.
 * Validation is async, so a schema may use async refinements.
 */
@Injectable()
export class SchemaValidationPipe implements PipeTransform {
  async transform(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
    if (metadata.type !== 'body' && metadata.type !== 'param') {
      if (schemaOf(metadata.metatype) !== undefined) {
        throw new MissingSchemaError(metadata.type, 'only body and params are validated');
      }
      return value;
    }
    const location = metadata.type === 'body' ? 'body' : 'params';
    if (metadata.data !== undefined) {
      throw new MissingSchemaError(
        location,
        `single field "${metadata.data}"; validate the whole ${location} object`,
      );
    }
    const schema = schemaOf(metadata.metatype);
    if (schema === undefined)
      throw new MissingSchemaError(location, 'type is not a schemaDto class');

    const result = await schema.safeParseAsync(value);
    if (result.success) return result.data;
    throw new RequestValidationError(
      result.error.issues.map((issue): FieldIssue => ({
        location,
        path: issue.path.map((key) => (typeof key === 'number' ? key : String(key))),
        code: issue.code,
        message: issue.message,
      })),
    );
  }
}
