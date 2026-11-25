// System Design §6.2 "Configured values (R-08)": docs/system-design.md#62-configured-values-r-08
//
// These values are versioned with the code and are never read from the environment.
// Changing one needs the project owner's approval and is a documented design revision of §6.2.
// Tests that need other values replace the AppConfig provider (config.module.ts).
//
// §6.2 rows that are behavior rules without a tunable value are implemented by their
// modules and are not constants here: session identifier rotation and revocation of other
// sessions (Identity), single-use tokens stored as verifiers and key rotation (Identity),
// deadline input in local time (Workspace), duplicate invitation (Organization), new card
// placement, status transition placement and reorder (Card workflow), retained attachment
// (Discussion and attachments, §5.4.3).

import { TEXT_LIMITS } from '@workaholyx/contracts';

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export type CardPriority = 'HIGH' | 'NORMAL' | 'LOW';
export type PersonalSortKey = 'priority' | 'dueAt' | 'createdAt' | 'id';

/** All durations are in seconds. Text limits count Unicode code points after trimming. */
export interface ConfiguredValues {
  readonly attachments: {
    readonly minSizeBytes: number;
    readonly maxSizeBytes: number;
    readonly maxActiveFilesPerCard: number;
  };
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
    readonly organizationName: number;
    readonly workspaceName: number;
    readonly boardName: number;
    readonly organizationDescription: number;
    readonly workspaceDescription: number;
    readonly boardDescription: number;
    readonly userName: number;
    readonly statusDisplayLabel: number;
  };
  readonly sessions: {
    readonly idleExpirySeconds: number;
    readonly absoluteExpirySeconds: number;
  };
  readonly tokens: {
    readonly emailVerificationSeconds: number;
    readonly passwordResetSeconds: number;
    readonly googleLinkStateSeconds: number;
    readonly invitationSeconds: number;
  };
  /** token = base64url(HMAC-SHA256(K[v], purpose ‖ rowId)); verifier = SHA-256(token). */
  readonly emailedTokenDerivation: {
    readonly hmacAlgorithm: 'sha256';
    readonly tokenEncoding: 'base64url';
    readonly verifierHashAlgorithm: 'sha256';
  };
  /** Includes the presigned PUT URL expiry. */
  readonly uploadAttemptSeconds: number;
  readonly observedContextSeconds: number;
  readonly operationIds: {
    readonly maxAgeSeconds: number;
    readonly maxFutureSeconds: number;
    readonly receiptRetentionSeconds: number;
  };
  readonly windowAnchorGraceSeconds: number;
  readonly realtimeReauthorizationIntervalSeconds: number;
  /** Used when the creating browser does not supply an IANA timezone. */
  readonly workspaceTimezoneFallback: string;
  readonly personalSort: {
    readonly keys: readonly PersonalSortKey[];
    readonly priorityOrder: readonly CardPriority[];
    /** Cards without a due time sort after every card with one. */
    readonly noDueTimeLast: boolean;
  };
  readonly deletionJournal: {
    readonly retentionSeconds: number;
    readonly objectLockMode: 'GOVERNANCE';
  };
  readonly backupRetentionSeconds: number;
}

function deepFreeze<T extends object>(value: T): T {
  for (const child of Object.values(value)) {
    if (typeof child === 'object' && child !== null) {
      deepFreeze(child as object);
    }
  }
  return Object.freeze(value);
}

export const CONFIGURED_VALUES: ConfiguredValues = deepFreeze({
  attachments: {
    minSizeBytes: 1,
    maxSizeBytes: 10_000_000,
    maxActiveFilesPerCard: 5,
  },
  // One definition, shared with the request schemas and the frontend.
  textLimits: TEXT_LIMITS,
  sessions: {
    idleExpirySeconds: 7 * DAY,
    absoluteExpirySeconds: 30 * DAY,
  },
  tokens: {
    emailVerificationSeconds: 24 * HOUR,
    passwordResetSeconds: 1 * HOUR,
    googleLinkStateSeconds: 10 * MINUTE,
    invitationSeconds: 7 * DAY,
  },
  emailedTokenDerivation: {
    hmacAlgorithm: 'sha256',
    tokenEncoding: 'base64url',
    verifierHashAlgorithm: 'sha256',
  },
  uploadAttemptSeconds: 15 * MINUTE,
  observedContextSeconds: 15 * MINUTE,
  operationIds: {
    maxAgeSeconds: 24 * HOUR,
    maxFutureSeconds: 10 * MINUTE,
    receiptRetentionSeconds: 7 * DAY,
  },
  windowAnchorGraceSeconds: 60,
  realtimeReauthorizationIntervalSeconds: 30,
  workspaceTimezoneFallback: 'UTC',
  personalSort: {
    keys: ['priority', 'dueAt', 'createdAt', 'id'],
    priorityOrder: ['HIGH', 'NORMAL', 'LOW'],
    noDueTimeLast: true,
  },
  deletionJournal: {
    retentionSeconds: 30 * DAY,
    objectLockMode: 'GOVERNANCE',
  },
  backupRetentionSeconds: 7 * DAY,
});
