import type { successEnvelopeSchema } from '@workaholyx/contracts';

/** Any schema of the contracts package. */
export type Schema = Parameters<typeof successEnvelopeSchema>[0];

/**
 * Checks an answer, just read from JSON, against its schema and ignores the fields the schema
 * does not know. The contract's response models are strict, so without this a tab opened before a
 * deployment would fail on the first field the deployment adds (System Design section 6.1). Any
 * other difference is a failure. Changes `answer`.
 */
export function parseAnswer<T extends Schema>(schema: T, answer: unknown) {
  for (;;) {
    const result = schema.safeParse(answer);
    if (result.success) return result;
    for (const issue of result.error.issues) {
      if (issue.code !== 'unrecognized_keys') return result;
      let owner = answer as Record<PropertyKey, unknown>;
      for (const step of issue.path) owner = owner[step] as Record<PropertyKey, unknown>;
      for (const key of issue.keys) Reflect.deleteProperty(owner, key);
    }
  }
}
