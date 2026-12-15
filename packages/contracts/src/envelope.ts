import { z } from 'zod';
import { errorCodeSchema, errorItemSchema } from './errors.js';
import { cursorMetaSchema } from './pagination.js';

/**
 * Every HTTP response body except file downloads is an envelope
 * `{ data, meta, errors, code, status }`:
 * - `status` repeats the HTTP status code;
 * - `code` is `OK` on success, `RECORDED_CODE` for a command recorded as an objection, otherwise an
 *   error code;
 * - `errors` is null on success; on failure it lists the errors and `data` is null;
 * - `meta` is present only on cursor-paginated lists.
 * The request ID travels in a response header, never in the envelope.
 */
export const SUCCESS_CODE = 'OK';

/**
 * The code of a command that was recorded as an objection instead of applied: an outcome in
 * `data`, not an error (System Design §4.8.2 step 4).
 */
export const RECORDED_CODE = 'DISPUTE_RECORDED';

const successStatusSchema = z.number().int().min(200).max(299);
const errorStatusSchema = z.number().int().min(400).max(599);

/** Envelope of a successful response that is not a paginated list. */
export function successEnvelopeSchema<T extends z.ZodType>(data: T) {
  return z.strictObject({
    data,
    errors: z.null(),
    code: z.literal(SUCCESS_CODE),
    status: successStatusSchema,
  });
}

/** Envelope of a successful cursor-paginated list. */
export function paginatedEnvelopeSchema<T extends z.ZodType>(item: T) {
  return z.strictObject({
    data: z.array(item),
    meta: cursorMetaSchema,
    errors: z.null(),
    code: z.literal(SUCCESS_CODE),
    status: successStatusSchema,
  });
}

/** Envelope of a command recorded as a dispute objection: a 2xx whose `code` says so. */
export function recordedEnvelopeSchema<T extends z.ZodType>(data: T) {
  return z.strictObject({
    data,
    errors: z.null(),
    code: z.literal(RECORDED_CODE),
    status: successStatusSchema,
  });
}

/** Envelope of a failed response. */
export const errorEnvelopeSchema = z.strictObject({
  data: z.null(),
  errors: z.array(errorItemSchema).min(1),
  code: errorCodeSchema,
  status: errorStatusSchema,
});

/** Any response of a non-paginated endpoint: success with `data`, or an error. */
export function envelopeSchema<T extends z.ZodType>(data: T) {
  return z.union([successEnvelopeSchema(data), errorEnvelopeSchema]);
}

/** A command's response: applied, recorded as a dispute objection, or refused. */
export function commandEnvelopeSchema<T extends z.ZodType, R extends z.ZodType>(
  data: T,
  recorded: R,
) {
  return z.union([
    successEnvelopeSchema(data),
    recordedEnvelopeSchema(recorded),
    errorEnvelopeSchema,
  ]);
}

export type SuccessEnvelope<T> = z.infer<ReturnType<typeof successEnvelopeSchema<z.ZodType<T>>>>;

export type PaginatedEnvelope<T> = z.infer<
  ReturnType<typeof paginatedEnvelopeSchema<z.ZodType<T>>>
>;

export type ErrorEnvelope = z.infer<typeof errorEnvelopeSchema>;

export type Envelope<T> = SuccessEnvelope<T> | ErrorEnvelope;
