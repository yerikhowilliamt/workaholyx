import 'reflect-metadata';
import { workerLogger } from './common/logging/logger.module';
import { createWorkerContext } from './worker.module';

async function bootstrap(): Promise<void> {
  // An invalid environment makes Nest log the error and exit with code 1.
  const worker = await createWorkerContext();
  // On SIGTERM/SIGINT, close the context and exit 0. Without useProcessExit, Nest re-raises
  // the signal after closing, so the process ends with 143 instead. Closing lets the job runner
  // finish its running jobs first, up to its drain limit.
  worker.enableShutdownHooks([], { useProcessExit: true });
  // The job runner's poll timer keeps the event loop busy until a shutdown signal.
}

// A failure while the context starts (the database check of PrismaService) rejects here: log it
// through the logger, never as Node's unhandled-rejection output with its stack and cause.
void bootstrap().catch((error: unknown) => {
  workerLogger.error(error);
  process.exitCode = 1;
});
