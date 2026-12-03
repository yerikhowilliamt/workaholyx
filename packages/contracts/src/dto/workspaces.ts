import { z } from 'zod';
import { limitedText, TEXT_LIMITS } from '../text.js';

/**
 * An IANA time zone name (ERD Workspace.timezone, D-18), returned in the runtime's canonical form
 * (`US/Pacific` becomes `America/Los_Angeles`, `utc` becomes `UTC`). Validity is what the
 * runtime's `Intl` data accepts, because `Intl.supportedValuesOf('timeZone')` omits `UTC`. A UTC
 * offset such as `+07:00`, which `Intl` also accepts, is not an IANA name and fails. A zone added
 * to tzdata after the runtime's ICU data fails until the runtime is upgraded.
 */
export const timezoneSchema = z.string().transform((zone, ctx) => {
  let canonical: string;
  try {
    canonical = new Intl.DateTimeFormat('en', { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    canonical = '';
  }
  if (canonical === '' || canonical.startsWith('+') || canonical.startsWith('-')) {
    ctx.addIssue({ code: 'custom', message: 'Unknown time zone' });
    return z.NEVER;
  }
  return canonical;
});

const workspaceNameSchema = limitedText(TEXT_LIMITS.workspaceName).min(1);

// The column allows null; blank text says nothing, so it is stored null.
const workspaceDescriptionSchema = limitedText(TEXT_LIMITS.workspaceDescription).transform(
  (text) => (text === '' ? null : text),
);

/**
 * `POST /organizations/:organizationId/workspaces`. An absent timezone is stored `UTC` (D-18:
 * the browser sends its own). The review policy is not part of it: a new workspace has review
 * disabled until a Workspace Owner sets it (FR-11), so `reviewRequired` fails as an unknown key.
 */
export const createWorkspaceRequestSchema = z.strictObject({
  name: workspaceNameSchema,
  description: workspaceDescriptionSchema.optional(),
  timezone: timezoneSchema.optional(),
});
export type CreateWorkspaceRequest = z.output<typeof createWorkspaceRequestSchema>;
