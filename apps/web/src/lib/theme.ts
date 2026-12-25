export type Theme = 'dark' | 'light';

export const THEME_KEY = 'workaholyx-theme';

/** An explicit choice wins; without one the system preference decides, dark unless it says light. */
export function resolveTheme(stored: string | null, prefersLight: boolean): Theme {
  if (stored === 'dark' || stored === 'light') return stored;
  return prefersLight ? 'light' : 'dark';
}

/** What the person chose; `system` follows the preference of the device. */
export type ThemeSetting = Theme | 'system';

// The choice of this page when the browser refuses to store it: it lasts until the next load.
let unstored: ThemeSetting | undefined;

function stored(): string | null {
  if (unstored !== undefined) return unstored;
  try {
    return localStorage.getItem(THEME_KEY);
  } catch {
    // Storage is blocked: the system preference decides.
    return null;
  }
}

export function themeSetting(): ThemeSetting {
  const setting = stored();
  return setting === 'dark' || setting === 'light' ? setting : 'system';
}

const LIGHT = '(prefers-color-scheme: light)';

/** Puts the theme on the page. Call it in the browser only. */
export function applyStoredTheme(): void {
  document.documentElement.dataset.theme = resolveTheme(stored(), matchMedia(LIGHT).matches);
}

/** Keeps the person's choice and applies it at once. */
export function chooseTheme(setting: ThemeSetting): void {
  try {
    if (setting === 'system') localStorage.removeItem(THEME_KEY);
    else localStorage.setItem(THEME_KEY, setting);
    unstored = undefined;
  } catch {
    unstored = setting;
  }
  applyStoredTheme();
}

/** Follows the device and the choice made in another tab, until the returned function is called. */
export function watchTheme(): () => void {
  const device = matchMedia(LIGHT);
  device.addEventListener('change', applyStoredTheme);
  window.addEventListener('storage', applyStoredTheme);
  return () => {
    device.removeEventListener('change', applyStoredTheme);
    window.removeEventListener('storage', applyStoredTheme);
  };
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
