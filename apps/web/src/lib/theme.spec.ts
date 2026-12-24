import { runInNewContext } from 'node:vm';
import { headScript, resolveTheme, THEME_KEY } from './theme';

describe('resolveTheme', () => {
  it.each([
    [null, false, 'dark'],
    [null, true, 'light'],
    ['dark', true, 'dark'],
    ['light', false, 'light'],
    ['neon', true, 'light'],
  ])('stored %s, system light %s', (stored, prefersLight, theme) => {
    expect(resolveTheme(stored, prefersLight)).toBe(theme);
  });
});

describe('headScript', () => {
  const run = (stored: () => string | null, prefersLight: boolean) => {
    // The script as the browser runs it, with only the globals it names.
    const page = {
      window: {} as Record<string, string>,
      document: { documentElement: { dataset: {} as Record<string, string> } },
      localStorage: { getItem: (key: string) => (key === THEME_KEY ? stored() : null) },
      matchMedia: () => ({ matches: prefersLight }),
    };
    runInNewContext(headScript('fake-nonce'), page);
    return { theme: page.document.documentElement.dataset.theme, window: page.window };
  };

  it('sets the stored theme and hands on the nonce', () => {
    expect(run(() => 'light', false)).toEqual({
      theme: 'light',
      window: { __webpack_nonce__: 'fake-nonce' },
    });
  });

  it('follows the system when storage is blocked', () => {
    const blocked = () => {
      throw new Error('SecurityError');
    };
    expect(run(blocked, true).theme).toBe('light');
  });
});
