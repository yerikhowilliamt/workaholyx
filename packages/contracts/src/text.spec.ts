import { codePointLength, limitedText } from './text.js';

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
