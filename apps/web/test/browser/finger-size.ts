import { expect, type Locator } from '@playwright/test';

/** The smallest target on a phone (design.md 4.4), in both directions. */
export async function expectFingerSize(target: Locator): Promise<void> {
  const box = await target.boundingBox();
  expect(Math.min(box?.width ?? 0, box?.height ?? 0)).toBeGreaterThanOrEqual(44);
}
