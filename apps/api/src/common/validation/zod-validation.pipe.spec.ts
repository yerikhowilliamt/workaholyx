import type { ArgumentMetadata } from '@nestjs/common';
import { APP_PIPE } from '@nestjs/core';
import { errorItemSchema, limitedText } from '@workaholyx/contracts';
import { z } from 'zod';
import { AppModule } from '../../app.module';
import { RequestValidationException, ZodValidationPipe } from './zod-validation.pipe';

const cardSchema = z.strictObject({
  title: z.string().min(1),
  priority: z.enum(['LOW', 'HIGH']),
  items: z.array(z.strictObject({ name: z.string().min(1) })),
});

const pipe = new ZodValidationPipe();

function body(schema?: z.ZodType): ArgumentMetadata {
  return { type: 'body', schema };
}

/** Runs the pipe and returns what it threw; fails the test if it did not throw. */
async function rejection(value: unknown, metadata: ArgumentMetadata): Promise<unknown> {
  try {
    await pipe.transform(value, metadata);
  } catch (error) {
    return error;
  }
  throw new Error('expected the pipe to throw');
}

async function validationErrors(value: unknown, metadata: ArgumentMetadata) {
  const error = await rejection(value, metadata);
  expect(error).toBeInstanceOf(RequestValidationException);
  const { errors } = error as RequestValidationException;
  for (const item of errors) {
    // Every item already has the contract shape of the envelope's `errors`.
    expect(() => errorItemSchema.parse(item)).not.toThrow();
  }
  return errors;
}

describe('ZodValidationPipe', () => {
  it('passes a valid body through unchanged', async () => {
    const input = { title: 'Card', priority: 'LOW', items: [{ name: 'one' }] };

    await expect(pipe.transform(input, body(cardSchema))).resolves.toEqual(input);
  });

  it('returns the parsed output, so text arrives trimmed', async () => {
    const schema = z.strictObject({ title: limitedText(10).min(1) });

    await expect(pipe.transform({ title: '  Card  ' }, body(schema))).resolves.toEqual({
      title: 'Card',
    });
  });

  it('produces one error item per failed field with its path', async () => {
    const input = { title: '', priority: 'URGENT', items: [{ name: 'ok' }, { name: '' }] };

    const errors = await validationErrors(input, body(cardSchema));

    expect(errors.map((item) => item.field).sort()).toEqual([
      'body.items.1.name',
      'body.priority',
      'body.title',
    ]);
    expect(errors.every((item) => item.code === 'VALIDATION_ERROR')).toBe(true);
  });

  it('keeps only the first issue when one field fails several checks', async () => {
    const schema = z.strictObject({ code: z.string().min(3).regex(/^x/) });

    const errors = await validationErrors({ code: 'a' }, body(schema));

    expect(errors).toEqual([
      {
        code: 'VALIDATION_ERROR',
        field: 'body.code',
        message: 'Too small: expected string to have >=3 characters',
      },
    ]);
  });

  it('reports each unrecognized key as its own field', async () => {
    const input = { title: 'Card', priority: 'LOW', items: [], extra1: 1, extra2: 2 };

    const errors = await validationErrors(input, body(cardSchema));

    expect(errors).toEqual([
      { code: 'VALIDATION_ERROR', field: 'body.extra1', message: 'Unrecognized key' },
      { code: 'VALIDATION_ERROR', field: 'body.extra2', message: 'Unrecognized key' },
    ]);
  });

  it('names the source alone when the whole value fails', async () => {
    const errors = await validationErrors('not an object', body(cardSchema));

    expect(errors.map((item) => item.field)).toEqual(['body']);
  });

  it('prefixes query and params paths, including a named parameter', async () => {
    const limitSchema = z.strictObject({ limit: z.coerce.number().int().max(100) });
    const idSchema = z.uuid();

    const queryErrors = await validationErrors(
      { limit: '500' },
      { type: 'query', schema: limitSchema },
    );
    const paramsErrors = await validationErrors(
      { cardId: 'x' },
      { type: 'param', schema: z.strictObject({ cardId: idSchema }) },
    );
    const namedErrors = await validationErrors('x', {
      type: 'param',
      data: 'id',
      schema: idSchema,
    });

    expect(queryErrors.map((item) => item.field)).toEqual(['query.limit']);
    expect(paramsErrors.map((item) => item.field)).toEqual(['params.cardId']);
    expect(namedErrors.map((item) => item.field)).toEqual(['params.id']);
  });

  it('gives an item a message when a refinement sets an empty one', async () => {
    const schema = z.strictObject({ name: z.string().refine(() => false, { message: '' }) });

    const errors = await validationErrors({ name: 'a' }, body(schema));

    expect(errors).toEqual([
      { code: 'VALIDATION_ERROR', field: 'body.name', message: 'Invalid input' },
    ]);
  });

  it('runs async refinements', async () => {
    const schema = z.strictObject({ name: z.string().refine(() => Promise.resolve(false)) });

    const errors = await validationErrors({ name: 'a' }, body(schema));

    expect(errors.map((item) => item.field)).toEqual(['body.name']);
  });

  it.each(['body', 'query', 'param'] as const)(
    'fails closed with a programming error when a %s has no schema',
    async (type) => {
      const error = await rejection({ any: 'value' }, { type });

      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(RequestValidationException);
      expect((error as Error).message).toBe(
        `The ${type} parameter has no Zod schema; declare one with { schema }`,
      );
    },
  );

  it('fails closed when the declared schema is not a Zod schema', async () => {
    const standardSchema = {
      '~standard': { version: 1, vendor: 'other', validate: (value: unknown) => ({ value }) },
    } as const;

    const error = await rejection('x', { type: 'param', data: 'id', schema: standardSchema });

    expect(error).not.toBeInstanceOf(RequestValidationException);
    expect((error as Error).message).toBe(
      'The param parameter "id" has no Zod schema; declare one with { schema }',
    );
  });

  it('passes a custom parameter through as the same reference', async () => {
    const user = { id: 'u1' };

    await expect(pipe.transform(user, { type: 'custom' })).resolves.toBe(user);
  });

  it('rejects a schema on a custom parameter', async () => {
    const error = await rejection({}, { type: 'custom', schema: cardSchema });

    expect(error).not.toBeInstanceOf(RequestValidationException);
    expect((error as Error).message).toBe('A schema on a custom parameter is not supported');
  });

  it('is registered globally by AppModule', () => {
    const providers: unknown = Reflect.getMetadata('providers', AppModule);

    expect(providers).toContainEqual({ provide: APP_PIPE, useClass: ZodValidationPipe });
  });
});
