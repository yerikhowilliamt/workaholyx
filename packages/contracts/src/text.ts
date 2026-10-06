import { z } from 'zod';

/**
 * Length of `text` in Unicode code points, not UTF-16 code units: a character outside the
 * Basic Multilingual Plane counts once. Grapheme clusters are not merged (an emoji ZWJ
 * sequence counts every code point), text is not normalized, and a lone surrogate counts once.
 */
export function codePointLength(text: string): number {
  // The string iterator yields code points; Array.from keeps that intent explicit.
  return Array.from(text).length;
}

/**
 * A string trimmed of leading and trailing whitespace (`String.prototype.trim`) whose trimmed
 * length is at most `maxCodePoints` Unicode code points. The output is the trimmed text.
 * Blank text passes; a field that must be nonblank adds `.min(1)`, which then also checks
 * the trimmed text. A longer text fails with a `too_big` issue, as `z.string().max()` does.
 */
export function limitedText(maxCodePoints: number) {
  if (!Number.isSafeInteger(maxCodePoints) || maxCodePoints < 1) {
    throw new RangeError(`maxCodePoints must be a positive integer, got ${String(maxCodePoints)}`);
  }
  return z
    .string()
    .trim()
    .superRefine((text, ctx) => {
      if (codePointLength(text) > maxCodePoints) {
        ctx.addIssue({
          code: 'too_big',
          origin: 'string',
          maximum: maxCodePoints,
          inclusive: true,
          input: text,
        });
      }
    });
}
