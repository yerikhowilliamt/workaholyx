import { z } from 'zod';

/** A class that carries a Zod schema, so a parameter's type names its validation. */
export interface SchemaDto<S extends z.ZodType> {
  new (): z.output<S>;
  readonly schema: S;
}

/**
 * Turns a schema (usually from `@workaholyx/contracts`) into a class usable as a
 * `@Body()` or `@Param()` type. The global `SchemaValidationPipe` finds the
 * schema through the parameter's design type:
 *
 * ```ts
 * class CreateCardBody extends schemaDto(createCardSchema) {}
 *
 * @Post()
 * create(@Body() body: CreateCardBody) {}
 * ```
 */
export function schemaDto<S extends z.ZodType>(schema: S): SchemaDto<S> {
  // A class, not an object: Nest records a parameter's class as its design type,
  // which is how the pipe finds the schema.
  // eslint-disable-next-line @typescript-eslint/no-extraneous-class
  class Dto {
    static readonly schema = schema;
  }
  return Dto as unknown as SchemaDto<S>;
}

/** The schema of a parameter's design type, if it was made with `schemaDto`. */
export function schemaOf(metatype: unknown): z.ZodType | undefined {
  if (typeof metatype !== 'function' || !('schema' in metatype)) return undefined;
  const schema: unknown = metatype.schema;
  return schema instanceof z.ZodType ? schema : undefined;
}
