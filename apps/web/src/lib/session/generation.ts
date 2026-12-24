/**
 * The time one person is signed in on this tab (System Design section 4.6). Its signal is aborted
 * when it ends, so a request that started in it is cancelled, and an answer that arrives anyway
 * is recognized as late.
 */
export interface Generation {
  readonly id: number;
  readonly signal: AbortSignal;
}

let controller = new AbortController();
let generation: Generation = { id: 0, signal: controller.signal };

export function currentGeneration(): Generation {
  return generation;
}

/** Ends the current generation, everywhere at once. Only the session calls it. */
export function nextGeneration(): void {
  controller.abort();
  controller = new AbortController();
  generation = { id: generation.id + 1, signal: controller.signal };
}
