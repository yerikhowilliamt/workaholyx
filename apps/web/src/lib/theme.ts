export type Theme = 'dark' | 'light';

export const THEME_KEY = 'workaholyx-theme';

/** An explicit choice wins; without one the system preference decides, dark unless it says light. */
export function resolveTheme(stored: string | null, prefersLight: boolean): Theme {
  if (stored === 'dark' || stored === 'light') return stored;
  return prefersLight ? 'light' : 'dark';
}

/** Puts the theme on the page. Call it in the browser only. */
export function applyStoredTheme(): void {
  let stored: string | null = null;
  try {
    stored = localStorage.getItem(THEME_KEY);
  } catch {
    // Storage is blocked: the system preference decides.
  }
  const prefersLight = matchMedia('(prefers-color-scheme: light)').matches;
  document.documentElement.dataset.theme = resolveTheme(stored, prefersLight);
}

/** Keeps the person's choice and applies it at once. */
export function chooseTheme(theme: Theme): void {
  try {
    localStorage.setItem(THEME_KEY, theme);
  } catch {
    // Storage is blocked: the choice lasts until the next load.
  }
  document.documentElement.dataset.theme = theme;
}

/**
 * The script of the page's head. It runs before the body exists, so the page is never painted in
 * the wrong theme. It also hands the request's nonce to the scroll lock of Radix, which adds a
 * style element when a dialog or a menu opens and reads `__webpack_nonce__` for it.
 */
export function headScript(nonce: string): string {
  return `window.__webpack_nonce__=${JSON.stringify(nonce)};
try{var s=null;try{s=localStorage.getItem(${JSON.stringify(THEME_KEY)})}catch(e){}
document.documentElement.dataset.theme=(${resolveTheme.toString()})(s,matchMedia('(prefers-color-scheme: light)').matches)}catch(e){}`;
}
