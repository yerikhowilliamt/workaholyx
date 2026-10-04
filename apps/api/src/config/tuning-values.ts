// Engineering values that are NOT System Design §6.2 rows.
//
// The design leaves these open (System Design §4.7 asks for "bounded batches",
// "bounded backoff" and a lease, without numbers), so they were chosen in the
// task that needed them and reported in its handoff (B1 micro-tasks §1). They
// live here, apart from CONFIGURED_VALUES, because changing one is an
// engineering decision recorded in a handoff, not a documented design change
// (AGENTS.md gate 4 covers only §6.2). Like the §6.2 values they are constants,
// never read from the environment; a test replaces the TUNING_VALUES provider
// in its Nest testing module (the B0.3 rule).

const SECOND_MS = 1000;
const MINUTE_MS = 60 * SECOND_MS;
const HOUR_MS = 60 * MINUTE_MS;

/** At most `limit` requests per fixed window of `windowMs` (B1.10). */
export interface RateLimitRule {
  readonly limit: number;
  readonly windowMs: number;
}

export interface TuningValues {
  readonly jobRunner: {
    /** Jobs claimed per claim transaction; the batch runs concurrently (B1.3). */
    readonly claimBatchSize: number;
    /** How long a claim is leased; an expired RUNNING job is claimable again. */
    readonly leaseMs: number;
    /** Wait between claims when the last claim found nothing (or failed). */
    readonly pollIntervalMs: number;
    /** Retry delay after the first failure; doubles per attempt up to the cap. */
    readonly backoffBaseMs: number;
    readonly backoffCapMs: number;
    /** `maxAttempts` written on a job whose enqueue site gives none. */
    readonly defaultMaxAttempts: number;
    /** How long shutdown waits for in-flight jobs. Below Docker's 10 s stop grace. */
    readonly shutdownTimeoutMs: number;
  };
  readonly email: {
    /** SMTP timeouts, all well below the job lease so a hung server cannot outlive it. */
    readonly connectionTimeoutMs: number;
    readonly greetingTimeoutMs: number;
    readonly socketTimeoutMs: number;
  };
  /**
   * Argon2id parameters for new password hashes (B1.5). System Design §8.1 asks
   * for parameters "benchmarked against host capacity and current OWASP password
   * guidance" and §6.2 has no row for them, so they are a tuning value. The OWASP
   * Password Storage minimums are the floor (the hasher's unit test enforces it);
   * the benchmark behind this set is in the B1.5 handoff. Each stored hash carries
   * its own parameters (ERD §2.1), so changing this set never breaks old hashes:
   * `needsRehash` reports them for an upgrade at the next sign-in.
   */
  readonly passwordHashing: {
    /** Bumped whenever the set below changes, for the handoff trail. */
    readonly parameterSetVersion: number;
    readonly memoryKiB: number;
    readonly timeCost: number;
    readonly parallelism: number;
    readonly hashLengthBytes: number;
    readonly saltLengthBytes: number;
    /**
     * A stored hash whose parameters exceed these is refused by `verify` without
     * being computed, so a corrupted row cannot make one sign-in allocate
     * gigabytes on a 2 GiB host (System Design §7.1).
     */
    readonly verifyCeiling: {
      readonly memoryKiB: number;
      readonly timeCost: number;
      readonly parallelism: number;
    };
  };
  /**
   * Password length bounds, in Unicode code points after NFKC normalization. PRD
   * FR-01 leaves them open; proposed in B1.5, decided by the user at the B1.5
   * stop point (2026-10-03, unchanged, no breached-password check) and applied
   * by the B1.6 request schemas. Minimum 15 because Workaholyx passwords are a single factor (OWASP
   * Authentication Cheat Sheet / NIST SP 800-63B); maximum 128 (at least 64 for
   * passphrases, bounded so a request cannot submit megabytes to the hasher).
   * No composition rules, no trimming, no truncation.
   */
  readonly password: {
    readonly minLength: number;
    readonly maxLength: number;
  };
  /**
   * Email address bound for registration and login (B1.6). System Design §6.2
   * gives no email limit, and citext handles case only. 254 characters is the
   * longest address an SMTP path can carry (RFC 5321: 256 including the angle
   * brackets); only ASCII addresses are accepted, so characters are bytes.
   */
  readonly account: {
    readonly emailMaxLength: number;
  };
  readonly sessions: {
    /**
     * `sessions.last_seen_at` is rewritten only when it is older than this
     * (B1.8; ERD §2.1 "Updates are throttled", without a number). The idle
     * expiry of §6.2 (7 days) is therefore enforced to within this interval,
     * and an active session costs at most one write per interval.
     */
    readonly lastSeenThrottleMs: number;
  };
  /**
   * Request rate limits (B1.10). System Design §7.1 asks for limits per account
   * and route where authenticated and IP-based controls for unauthenticated
   * traffic, with values "measured, not invented"; §6.2 has no row for them, so
   * these are initial values chosen against the documented workload (15 active
   * users, PRD NFR-01, V-13) and reported in the B1.9–B1.11 handoff with their
   * arithmetic; V-13 confirms they do not throttle it. Counters are in memory:
   * they reset on restart and are not shared between processes (§7.1).
   */
  readonly rateLimits: {
    readonly rules: {
      /** Per client IP. Also bounds Argon2id work: one verification per attempt. */
      readonly login: RateLimitRule;
      /** Per client IP. Each new address costs a hash and sends an email. */
      readonly register: RateLimitRule;
      /** Per client IP. Tokens are 256-bit, so this bounds cost, not guessing. */
      readonly verifyEmail: RateLimitRule;
      /** Per client IP. Sends an email: kept low against mailbox flooding. */
      readonly passwordResetRequest: RateLimitRule;
      /** Per client IP. Costs a hash per attempt. */
      readonly passwordResetConfirm: RateLimitRule;
      /** Per account. Verifies the current password: bounds guessing with a stolen session. */
      readonly passwordChange: RateLimitRule;
      /**
       * Per client IP (B1.12). Like `login`: one ID-token verification per
       * attempt; a first sign-in with an address Google does not vouch for
       * also sends an email.
       */
      readonly googleSignIn: RateLimitRule;
      /** Per account (B1.13). Each attempt costs one Argon2id hash. */
      readonly passwordAdd: RateLimitRule;
      /** Per account (B1.13). Each request writes one GOOGLE_LINK token row. */
      readonly googleLinkStart: RateLimitRule;
      /** Per account (B1.13). Each attempt verifies one ID token. */
      readonly googleLinkComplete: RateLimitRule;
      /** Per account and route, for every authenticated route without its own rule. */
      readonly authenticatedDefault: RateLimitRule;
    };
    /** Live counters kept at most; past it the oldest are evicted (memory bound). */
    readonly maxBuckets: number;
    /** Expired counters are swept at most this often. */
    readonly sweepIntervalMs: number;
  };
}

export const TUNING_VALUES_V1: TuningValues = Object.freeze({
  jobRunner: Object.freeze({
    claimBatchSize: 10,
    leaseMs: 5 * MINUTE_MS,
    pollIntervalMs: SECOND_MS,
    backoffBaseMs: 10 * SECOND_MS,
    backoffCapMs: 15 * MINUTE_MS,
    defaultMaxAttempts: 8,
    shutdownTimeoutMs: 8 * SECOND_MS,
  }),
  email: Object.freeze({
    connectionTimeoutMs: 10 * SECOND_MS,
    greetingTimeoutMs: 10 * SECOND_MS,
    socketTimeoutMs: 60 * SECOND_MS,
  }),
  passwordHashing: Object.freeze({
    parameterSetVersion: 1,
    // 19 MiB, 3 passes, 1 lane: one pass above the OWASP "m=19456, t=2, p=1" row.
    memoryKiB: 19456,
    timeCost: 3,
    parallelism: 1,
    hashLengthBytes: 32,
    saltLengthBytes: 16,
    verifyCeiling: Object.freeze({ memoryKiB: 262144, timeCost: 10, parallelism: 4 }),
  }),
  password: Object.freeze({
    minLength: 15,
    maxLength: 128,
  }),
  account: Object.freeze({
    emailMaxLength: 254,
  }),
  sessions: Object.freeze({
    lastSeenThrottleMs: 5 * MINUTE_MS,
  }),
  // Arithmetic against the workload (15 users, possibly behind one NAT or one
  // load generator in V-13) is in the B1.9–B1.11 handoff, section 3.
  rateLimits: Object.freeze({
    rules: Object.freeze({
      login: Object.freeze({ limit: 60, windowMs: 15 * MINUTE_MS }),
      register: Object.freeze({ limit: 20, windowMs: HOUR_MS }),
      verifyEmail: Object.freeze({ limit: 60, windowMs: HOUR_MS }),
      passwordResetRequest: Object.freeze({ limit: 10, windowMs: HOUR_MS }),
      passwordResetConfirm: Object.freeze({ limit: 30, windowMs: HOUR_MS }),
      passwordChange: Object.freeze({ limit: 10, windowMs: 15 * MINUTE_MS }),
      googleSignIn: Object.freeze({ limit: 60, windowMs: 15 * MINUTE_MS }),
      passwordAdd: Object.freeze({ limit: 10, windowMs: 15 * MINUTE_MS }),
      googleLinkStart: Object.freeze({ limit: 10, windowMs: 15 * MINUTE_MS }),
      googleLinkComplete: Object.freeze({ limit: 10, windowMs: 15 * MINUTE_MS }),
      authenticatedDefault: Object.freeze({ limit: 300, windowMs: MINUTE_MS }),
    }),
    maxBuckets: 10_000,
    sweepIntervalMs: MINUTE_MS,
  }),
});
