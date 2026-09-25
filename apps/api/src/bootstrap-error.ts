import { EnvironmentValidationError } from './config/environment.js';

/** Reports a startup failure on stderr and sets a failing exit code. */
export function reportBootstrapError(processName: string, error: unknown): void {
  const message =
    error instanceof EnvironmentValidationError
      ? error.message
      : error instanceof Error
        ? (error.stack ?? error.message)
        : String(error);
  process.stderr.write(`${processName} failed to start. ${message}\n`);
  process.exitCode = 1;
}
