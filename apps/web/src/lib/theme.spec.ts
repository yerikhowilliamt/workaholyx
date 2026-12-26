import { runInNewContext } from 'node:vm';
import { chooseTheme, headScript, resolveTheme, THEME_KEY, themeSetting } from './theme';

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

describe('chooseTheme', () => {
  const kept = new Map<string, string>();
  const storage = {
    getItem: (key: string) => kept.get(key) ?? null,
    setItem: (key: string, value: string) => void kept.set(key, value),
    removeItem: (key: string) => void kept.delete(key),
  };
  const dataset: Record<string, string> = {};
  const page = {
    document: { documentElement: { dataset } },
    matchMedia: () => ({ matches: true }),
  };
  beforeEach(() => {
    kept.clear();
    Object.assign(globalThis, page, { localStorage: storage });
  });
  afterAll(() => {
    for (const name of [...Object.keys(page), 'localStorage']) {
      Reflect.deleteProperty(globalThis, name);
    }
  });

  it('keeps an explicit choice, and nothing for the device', () => {
    chooseTheme('dark');
    expect([dataset.theme, themeSetting(), [...kept]]).toEqual([
      'dark',
      'dark',
      [[THEME_KEY, 'dark']],
    ]);
    chooseTheme('system');
    expect([dataset.theme, themeSetting(), [...kept]]).toEqual(['light', 'system', []]);
  });

  it('applies the choice when the browser reads but does not store, until it stores again', () => {
    const full = () => {
      throw new Error('QuotaExceededError');
    };
    Object.assign(globalThis, { localStorage: { ...storage, setItem: full } });
    chooseTheme('dark');
    expect([dataset.theme, themeSetting()]).toEqual(['dark', 'dark']);
    Object.assign(globalThis, { localStorage: storage });
    chooseTheme('light');
    kept.set(THEME_KEY, 'dark');
    expect(themeSetting()).toBe('dark');
  });

  it('takes an unknown stored value for no choice', () => {
    kept.set(THEME_KEY, 'neon');
    expect(themeSetting()).toBe('system');
  });
});
