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
});
