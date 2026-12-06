import { codePointLength, limitedText, TEXT_LIMITS } from './text.js';

describe('TEXT_LIMITS', () => {
  it('equals the text limits of System Design §6.2 and is frozen', () => {
    // Transcribed from the §6.2 row "Text limits (Unicode code points)", not from text.ts.
    expect(TEXT_LIMITS).toStrictEqual({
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
    });
    expect(Object.isFrozen(TEXT_LIMITS)).toBe(true);
  });
});

// U+1D49C MATHEMATICAL SCRIPT CAPITAL A: one code point, two UTF-16 code units.
const SCRIPT_A = '\u{1D49C}';
const GRINNING_FACE = '\u{1F600}';
// MAN, ZWJ, WOMAN, ZWJ, GIRL: one grapheme, five code points.
const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';

describe('codePointLength', () => {
  it('counts code points, not UTF-16 code units', () => {
    expect(codePointLength('')).toBe(0);
    expect(codePointLength('abc')).toBe(3);
    expect(GRINNING_FACE).toHaveLength(2);
    expect(codePointLength(GRINNING_FACE)).toBe(1);
  });

  it('counts every code point of a grapheme cluster', () => {
    expect(codePointLength(FAMILY)).toBe(5);
  });

  it('counts a lone surrogate as one code point', () => {
    expect(codePointLength('\uD800')).toBe(1);
  });
});

describe('limitedText', () => {
  it('accepts exactly the limit in code points when the text has characters outside the BMP', () => {
    const text = SCRIPT_A.repeat(200);
    expect(text.length).toBeGreaterThan(200);

    expect(limitedText(200).safeParse(text)).toEqual({ success: true, data: text });
  });

  it('rejects one code point over the limit with a too_big issue', () => {
    const result = limitedText(200).safeParse(SCRIPT_A.repeat(201));

    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({ code: 'too_big', origin: 'string', maximum: 200, path: [] }),
    ]);
  });

  it('applies the limit to mixed BMP and astral text', () => {
    const atLimit = `a${GRINNING_FACE}b${FAMILY}`; // 1 + 1 + 1 + 5 = 8 code points
    expect(atLimit).toHaveLength(12);

    expect(limitedText(8).safeParse(atLimit).success).toBe(true);
    expect(limitedText(8).safeParse(`${atLimit}c`).success).toBe(false);
  });

  it('trims before counting and returns the trimmed text', () => {
    const result = limitedText(3).safeParse(` \t\n${GRINNING_FACE}b${GRINNING_FACE}\u3000\r\n`);

    expect(result).toEqual({ success: true, data: `${GRINNING_FACE}b${GRINNING_FACE}` });
  });

  it('counts whitespace inside the text', () => {
    expect(limitedText(3).safeParse('a b').success).toBe(true);
    expect(limitedText(3).safeParse('a  b').success).toBe(false);
  });

  it('lets blank text pass, and a chained min(1) rejects it after trimming', () => {
    expect(limitedText(5).safeParse('   ')).toEqual({ success: true, data: '' });

    const nonblank = limitedText(5).min(1);
    expect(nonblank.safeParse('   ').success).toBe(false);
    expect(nonblank.safeParse('  x  ')).toEqual({ success: true, data: 'x' });
  });

  // U+0085 is Unicode White_Space, but String.prototype.trim keeps it.
  it('trims NEXT LINE (U+0085) at the edges like any other whitespace, and keeps it inside', () => {
    const nonblank = limitedText(5).min(1);
    expect(nonblank.safeParse('\u0085').success).toBe(false);
    expect(nonblank.safeParse(' \u0085\t\u0085 ').success).toBe(false);
    expect(nonblank.safeParse('\u0085a\u0085b\u0085')).toEqual({
      success: true,
      data: 'a\u0085b',
    });
  });

  // Unicode White_Space (25 characters, U+0085 included) and U+FEFF, which trim also strips.
  const EDGE_WHITESPACE = [
    ...['\t', '\n', '\v', '\f', '\r', ' ', '\u0085', '\u00a0', '\u1680'],
    ...Array.from({ length: 11 }, (_, index) => String.fromCodePoint(0x2000 + index)),
    ...['\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff'],
  ];

  it.each(EDGE_WHITESPACE.map((char) => [char.codePointAt(0)?.toString(16), char]))(
    'trims U+%s at both edges, and a text of it alone is blank',
    (_, char) => {
      expect(limitedText(5).safeParse(`${char}a${char}`)).toEqual({ success: true, data: 'a' });
      expect(limitedText(5).min(1).safeParse(char.repeat(3)).success).toBe(false);
    },
  );

  // Not whitespace: U+200B ZERO WIDTH SPACE, and U+180E, which Unicode 6.3 moved out of it.
  it.each([
    ['200b', '\u200b'],
    ['180e', '\u180e'],
  ])('keeps U+%s at the edges', (_, char) => {
    expect(limitedText(5).safeParse(`${char}a${char}`)).toEqual({
      success: true,
      data: `${char}a${char}`,
    });
  });

  // Jest cannot interrupt synchronous code, so the bound is measured: a linear trim takes a few
  // milliseconds on these inputs, a quadratic one (a backtracking regex) tens of seconds.
  it('trims in linear time when a long run of whitespace sits inside the text', () => {
    for (const run of [' '.repeat(100_000), '\u0085'.repeat(100_000)]) {
      const started = performance.now();
      const result = limitedText(500_000).safeParse(` a${run}b `);
      expect(performance.now() - started).toBeLessThan(1_000);
      expect(result).toEqual({ success: true, data: `a${run}b` });
    }
  });

  it.each([
    ['inside the text', 'a\u0000b'],
    ['as the whole text', '\u0000'],
  ])('rejects a null character %s with one custom issue', (_case, text) => {
    const result = limitedText(5).safeParse(text);

    expect(result.success).toBe(false);
    expect(result.error?.issues).toEqual([
      expect.objectContaining({
        code: 'custom',
        message: 'Text must not contain a null character',
        path: [],
      }),
    ]);
  });

  it('rejects a value that is not a string', () => {
    const result = limitedText(5).safeParse(12345);

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.code).toBe('invalid_type');
  });

  it.each([0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY])(
    'throws a RangeError for the limit %p',
    (limit) => {
      expect(() => limitedText(limit)).toThrow(RangeError);
    },
  );
});
