/**
 * Google's sign-in script and its button. Google documents no other way to its popup than the
 * button it draws itself, and forbids a copy of the script.
 *
 * A policy belongs to the document that was loaded, not to the address the router shows later. So
 * the button works only in a document that was loaded as one of Google's pages: `documentFits()`.
 */
import { isGooglePage } from './security-headers';
import { currentGeneration } from './session/generation';

interface GoogleId {
  initialize(options: {
    client_id: string;
    nonce?: string;
    callback: (answer: { credential?: string }) => void;
  }): void;
  renderButton(parent: HTMLElement, options: Record<string, string | number>): void;
}

declare global {
  interface Window {
    google?: { accounts?: { id?: GoogleId } };
    /** Set in the page's head. */
    __webpack_nonce__?: string;
  }
}

let loadedPath: string | undefined;

/** Call it before the router starts, which changes the address without loading a page. */
export function rememberLoadedPage(): void {
  loadedPath = window.location.pathname;
}

export function documentFits(): boolean {
  return loadedPath !== undefined && isGooglePage(loadedPath);
}

let clientIdSeen = false;

/** Call it where the page shows that the server has a client ID: only then is a policy wider. */
export function rememberClientId(): void {
  clientIdSeen = true;
}

/**
 * Whether the page at `pathname` needs a document of its own, because this one still has the wider
 * policy and perhaps Google's script. The next one is loaded elsewhere, so this never repeats.
 */
export function mustLeaveDocument(pathname: string): boolean {
  return clientIdSeen && documentFits() && !isGooglePage(pathname);
}

/**
 * Whether `pathname` should be loaded again without asking. Only for a document that has never
 * shown an account, so that nothing is lost, and never for one that was loaded at this address:
 * loading it again would change nothing, and would not end.
 */
export function shouldReload(pathname: string): boolean {
  if (documentFits() || loadedPath === undefined || loadedPath === pathname) return false;
  return currentGeneration().id === 0;
}

let library: Promise<GoogleId> | undefined;

/** Loads the script once per document; after a failure the next call tries again. */
export function loadGoogle(): Promise<GoogleId> {
  library ??= new Promise<GoogleId>((resolve, reject) => {
    const script = document.createElement('script');
    // The interface is in English, whatever the language of the browser.
    script.src = 'https://accounts.google.com/gsi/client?hl=en';
    // The script gives this nonce to the style element it adds.
    script.nonce = window.__webpack_nonce__ ?? '';
    const fail = () => {
      library = undefined;
      script.remove();
      reject(new Error("Google's script did not load."));
    };
    script.onload = () => {
      const id = window.google?.accounts?.id;
      if (id === undefined) fail();
      else resolve(id);
    };
    script.onerror = fail;
    document.head.append(script);
  });
  return library;
}

/** The label of the button, as Google names it. */
export type GoogleLabel = 'signin_with' | 'signup_with' | 'continue_with';

/**
 * What a card leaves on a screen of 320px: 16px of gutter and 16px of padding on each side. Google
 * draws the width once, so one that followed the card would be too wide after the phone is turned.
 */
const WIDTH = 256;

/**
 * Draws Google's button into `parent`. `onToken` gets the ID token of each sign-in that ends
 * before the returned function is called; a later one is dropped.
 */
export function showGoogleButton(
  google: GoogleId,
  parent: HTMLElement,
  { clientId, nonce, label }: { clientId: string; nonce: string | undefined; label: GoogleLabel },
  onToken: (idToken: string) => void,
): () => void {
  let wanted = true;
  google.initialize({
    client_id: clientId,
    ...(nonce === undefined ? {} : { nonce }),
    callback: ({ credential }) => {
      if (wanted && credential !== undefined) onToken(credential);
    },
  });
  google.renderButton(parent, {
    type: 'standard',
    theme: 'outline',
    size: 'large',
    shape: 'pill',
    text: label,
    locale: 'en',
    width: WIDTH,
  });
  return () => {
    wanted = false;
    parent.replaceChildren();
  };
}
