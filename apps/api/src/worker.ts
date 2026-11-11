import 'reflect-metadata';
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

void bootstrap();
