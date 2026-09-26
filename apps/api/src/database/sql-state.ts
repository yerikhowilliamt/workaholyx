// SQLSTATE classification for Prisma 7 errors (@prisma/adapter-pg). Classify
// database errors only through this helper: the error shape depends on where
// PostgreSQL raised the error (ERR-005).

/** SQLSTATE codes the API reacts to. */
export const SqlState = {
  deadlockDetected: '40P01',
  uniqueViolation: '23505',
  checkViolation: '23514',
  lockNotAvailable: '55P03',
  inFailedSqlTransaction: '25P02',
} as const;

interface AdapterCause {
  cause?: { originalCode?: unknown };
}

/**
 * The PostgreSQL SQLSTATE carried by an error, or `undefined` when the error
 * did not come from PostgreSQL. Two shapes occur:
 * - a statement error is a PrismaClientKnownRequestError whose
 *   `meta.driverAdapterError.cause.originalCode` holds the code;
 * - an error raised at COMMIT (for example a deferred constraint) rejects
 *   `$transaction` with the bare DriverAdapterError, whose
 *   `cause.originalCode` holds the code.
 */
export function sqlState(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const bare: AdapterCause = error;
  const wrapped = (error as { meta?: { driverAdapterError?: AdapterCause } }).meta
    ?.driverAdapterError;
  const code = (wrapped ?? bare).cause?.originalCode;
  return typeof code === 'string' ? code : undefined;
}
