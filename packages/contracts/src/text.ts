import { z } from 'zod';

/**
 * The text limits of System Design §6.2 "Text limits (Unicode code points)". Limits apply after
 * trimming (`limitedText`). Changing a value needs the project owner's approval and is a
 * documented revision of §6.2.
 */
export const TEXT_LIMITS = Object.freeze({
  cardTitle: 200,
  cardDescription: 10_000,
  workSummary: 5_000,
  revisionReason: 5_000,
  cancellationReason: 5_000,
  disputeReason: 5_000,
  expectedOutcome: 5_000,
  decisionReason: 5_000,
  comment: 5_000,
  organizationName: 100,
  workspaceName: 100,
  boardName: 100,
  organizationDescription: 1_000,
  workspaceDescription: 1_000,
  boardDescription: 1_000,
  userName: 100,
  statusDisplayLabel: 40,
} as const);

/**
 * Length of `text` in Unicode code points, not UTF-16 code units: a character outside the
 * Basic Multilingual Plane counts once. Grapheme clusters are not merged (an emoji ZWJ
 * sequence counts every code point), text is not normalized, and a lone surrogate counts once.
 */
export function codePointLength(text: string): number {
  // The string iterator yields code points; Array.from keeps that intent explicit.
  return Array.from(text).length;
}

// What `String.prototype.trim` strips (Unicode White_Space without U+0085, and U+FEFF) plus
// U+0085 (NEXT LINE), which it leaves; without it a text of NEL only would count as nonblank
// (FR-18).
const isEdgeWhitespace = (char: string): boolean => char === '\u0085' || char.trim() === '';

// A scan from both ends, linear in the length: a regex such as /[\s]+$/ backtracks over every
// inner run of whitespace and takes quadratic time on a public request body.
function trimEdges(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isEdgeWhitespace(text.charAt(start))) start += 1;
  while (end > start && isEdgeWhitespace(text.charAt(end - 1))) end -= 1;
  return text.slice(start, end);
}

/**
 * A string trimmed of leading and trailing whitespace (`String.prototype.trim`, and U+0085)
 * whose trimmed length is at most `maxCodePoints` Unicode code points. The output is the trimmed
 * text.
 * Blank text passes; a field that must be nonblank adds `.min(1)`, which then also checks
 * the trimmed text. A longer text fails with a `too_big` issue, as `z.string().max()` does.
 * Text that contains U+0000 fails with a `custom` issue: PostgreSQL `text` cannot store it.
 */
export function limitedText(maxCodePoints: number) {
  if (!Number.isSafeInteger(maxCodePoints) || maxCodePoints < 1) {
    throw new RangeError(`maxCodePoints must be a positive integer, got ${String(maxCodePoints)}`);
  }
  return z
    .string()
    .overwrite(trimEdges)
    .superRefine((text, ctx) => {
      if (text.includes('\u0000')) {
        ctx.addIssue({ code: 'custom', message: 'Text must not contain a null character' });
      }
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
