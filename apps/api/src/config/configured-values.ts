// The configured values of System Design §6.2 (R-08):
// docs/system-design.md#62-configured-values-r-08
//
// These are constants, never read from the environment, so a deployment cannot
// change them. Changing one is a documented design change (AGENTS.md approval
// gate 4). A test overrides a value only by replacing the CONFIGURED_VALUES
// provider in the Nest testing module.

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export interface ConfiguredValues {
  /** Version of the System Design these values come from. */
  readonly version: string;
  readonly attachments: {
    readonly minBytes: number;
    readonly maxBytes: number;
    readonly maxActivePerCard: number;
  };
  /** Unicode code points, applied after trimming. */
  readonly textLimits: {
    readonly cardTitle: number;
    readonly cardDescription: number;
    readonly workSummary: number;
    readonly revisionReason: number;
    readonly cancellationReason: number;
    readonly disputeReason: number;
    readonly expectedOutcome: number;
    readonly decisionReason: number;
    readonly comment: number;
    readonly scopeName: number;
    readonly scopeDescription: number;
    readonly userName: number;
    readonly statusDisplayLabel: number;
  };
  readonly sessions: {
    readonly idleExpiryMs: number;
    readonly absoluteExpiryMs: number;
  };
  readonly tokens: {
    readonly emailVerificationMs: number;
    readonly passwordResetMs: number;
    readonly googleLinkStateMs: number;
    readonly invitationMs: number;
  };
  readonly uploadAttemptMs: number;
  readonly observedContextMs: number;
  readonly operationIds: {
    readonly maxAgeMs: number;
    readonly maxFutureMs: number;
    readonly receiptRetentionMs: number;
  };
  readonly windowAnchorGraceMs: number;
  readonly realtimeReauthorizationIntervalMs: number;
  readonly workspaceTimezoneFallback: string;
  readonly deletionJournalRetentionMs: number;
  readonly backupRetentionMs: number;
}

type DeepReadonly<T> = { readonly [K in keyof T]: DeepReadonly<T[K]> };

function deepFreeze<T extends object>(value: T): DeepReadonly<T> {
  for (const child of Object.values(value)) {
    if (typeof child === 'object' && child !== null) {
      deepFreeze(child as object);
    }
  }
  return Object.freeze(value);
}

export const CONFIGURED_VALUES_V1: ConfiguredValues = deepFreeze({
  version: 'system-design-1.1',
  attachments: {
    minBytes: 1,
    maxBytes: 10_000_000,
    maxActivePerCard: 5,
  },
  textLimits: {
    cardTitle: 200,
    cardDescription: 10_000,
    workSummary: 5_000,
    revisionReason: 5_000,
    cancellationReason: 5_000,
    disputeReason: 5_000,
    expectedOutcome: 5_000,
    decisionReason: 5_000,
    comment: 5_000,
    scopeName: 100,
    scopeDescription: 1_000,
    userName: 100,
    statusDisplayLabel: 40,
  },
  sessions: {
    idleExpiryMs: 7 * DAY_MS,
    absoluteExpiryMs: 30 * DAY_MS,
  },
  tokens: {
    emailVerificationMs: 24 * HOUR_MS,
    passwordResetMs: 1 * HOUR_MS,
    googleLinkStateMs: 10 * MINUTE_MS,
    invitationMs: 7 * DAY_MS,
  },
  uploadAttemptMs: 15 * MINUTE_MS,
  observedContextMs: 15 * MINUTE_MS,
  operationIds: {
    maxAgeMs: 24 * HOUR_MS,
    maxFutureMs: 10 * MINUTE_MS,
    receiptRetentionMs: 7 * DAY_MS,
  },
  windowAnchorGraceMs: 60 * SECOND_MS,
  realtimeReauthorizationIntervalMs: 30 * SECOND_MS,
  workspaceTimezoneFallback: 'UTC',
  deletionJournalRetentionMs: 30 * DAY_MS,
  backupRetentionMs: 7 * DAY_MS,
});
