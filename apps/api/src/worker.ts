import 'reflect-metadata';
import { createWorkerContext } from './worker.module';

// The longest delay setInterval accepts (about 24.8 days).
const MAX_TIMER_DELAY_MS = 2_147_483_647;

async function bootstrap(): Promise<void> {
  // An invalid environment makes Nest log the error and exit with code 1.
  const worker = await createWorkerContext();
  // On SIGTERM/SIGINT, close the context and exit 0. Without useProcessExit, Nest re-raises
  // the signal after closing, so the process ends with 143 instead.
  worker.enableShutdownHooks([], { useProcessExit: true });
  // Nothing else keeps the event loop busy yet, so Node would exit at once. This timer holds
  // the process until a shutdown signal; the B2 job runner replaces it.
  setInterval(() => undefined, MAX_TIMER_DELAY_MS);
}

void bootstrap();
