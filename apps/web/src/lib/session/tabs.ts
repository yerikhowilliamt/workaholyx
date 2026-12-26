// Every tab shares the session cookie, so a sign-in or sign-out in one tab changes the account of
// all of them. The message says only that, never who.
let channel: BroadcastChannel | undefined;

/** Calls `onChange` when another tab signs in or out, until the returned function is called. */
export function listenToOtherTabs(onChange: () => void): () => void {
  const opened = new BroadcastChannel('workaholyx-session');
  opened.onmessage = onChange;
  channel = opened;
  return () => {
    opened.close();
  };
}

/** Tells the other tabs. This tab does not hear it, because it sends on the channel it listens to. */
export function tellOtherTabs(): void {
  channel?.postMessage('session changed');
}
