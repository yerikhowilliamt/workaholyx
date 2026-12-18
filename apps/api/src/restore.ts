import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { EXIT, parseSnapshotTime, RestoreSteps } from './modules/restore/restore-steps';
import { RestoreModule, restoreLogger } from './modules/restore/restore.module';

// The restore reconciliation tool (System Design §5.3, §5.4.4), run after a database restore with
// the API and the worker stopped, and with credentials that may list and read the journals:
//
//   node dist/restore.js --snapshot-finished-at 20261218T095712.123456Z
//
// The time is the second one in the backup's key (its finish time, no earlier than any commit in
// the dump), in that basic form or as extended ISO 8601 in UTC. The tool never reads `backups/`:
// the operator chooses the backup and passes its time. Exit codes: 0 done, 1 refused or failed,
// 2 a journal cannot be read, 3 a scope would lose its last owner, 4 an active file has no object
// (restore-steps.ts).

const OPTION = '--snapshot-finished-at';

async function main(argv: readonly string[]): Promise<number> {
  const index = argv.indexOf(OPTION);
  const snapshotFinishedAt = parseSnapshotTime(index < 0 ? undefined : argv[index + 1]);
  if (argv.length !== 2 || index !== 0 || snapshotFinishedAt === undefined) {
    restoreLogger.write(
      'error',
      { event: 'restore.refused', code: 'INVALID_ARGUMENTS' },
      `Usage: restore.js ${OPTION} <UTC time>`,
    );
    return EXIT.FAILED;
  }
  const context = await NestFactory.createApplicationContext(RestoreModule, {
    logger: restoreLogger,
  });
  try {
    return await context.get(RestoreSteps).run(snapshotFinishedAt);
  } finally {
    await context.close();
  }
}

// A failure outside the steps' own stops (the database, an invalid environment) is logged through
// the logger, never as Node's unhandled-rejection output, and exits 1.
main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    restoreLogger.error(error);
    process.exitCode = EXIT.FAILED;
  },
);
