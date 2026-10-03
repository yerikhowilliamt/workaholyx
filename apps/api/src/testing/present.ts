// Test-only: read an item or value that the test requires to exist, failing
// with a clear message instead of using a non-null assertion (forbidden by the
// lint rules).

/** `items[index]`; throws when there is no such item. */
export function at<T>(items: readonly T[], index = 0): T {
  const item = items[index];
  if (item === undefined) {
    throw new Error(
      `expected an item at index ${String(index)}, length is ${String(items.length)}`,
    );
  }
  return item;
}

/** `value`; throws when it is null or undefined. */
export function present<T>(value: T | null | undefined, what = 'value'): T {
  if (value === null || value === undefined) throw new Error(`expected ${what} to be present`);
  return value;
}
