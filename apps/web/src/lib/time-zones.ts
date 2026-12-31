import { timezoneSchema } from '@workaholyx/contracts';

/** The zone a new workspace starts with: the browser's, or UTC when the contract refuses it. */
export function startingTimeZone(
  zone: string | undefined = Intl.DateTimeFormat().resolvedOptions().timeZone,
): string {
  const result = timezoneSchema.safeParse(zone);
  return result.success ? result.data : 'UTC';
}

/**
 * Every zone to choose from. A runtime's own list has no `UTC`, and can name a zone otherwise than
 * the one that is chosen (`Asia/Calcutta`, `Asia/Kolkata`), so both are always in it.
 */
export function timeZones(chosen: string): string[] {
  return [...new Set([...Intl.supportedValuesOf('timeZone'), 'UTC', chosen])].sort();
}
