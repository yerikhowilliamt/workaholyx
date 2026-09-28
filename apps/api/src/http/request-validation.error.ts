import type { FieldIssue } from '@workaholyx/contracts';

/** A request body or path parameters failed their schema (HTTP 400, `VALIDATION_FAILED`). */
export class RequestValidationError extends Error {
  constructor(readonly issues: readonly FieldIssue[]) {
    super('Request validation failed');
    this.name = 'RequestValidationError';
  }
}

/**
 * A route reads a body or path parameters without a schema, or types another
 * parameter kind with a schema the pipe does not apply. This is a programming error, so it surfaces as HTTP 500: no input reaches a handler
 * unvalidated.
 */
export class MissingSchemaError extends Error {
  constructor(location: string, reason: string) {
    super(`Route ${location} parameter has no schema: ${reason}`);
    this.name = 'MissingSchemaError';
  }
}
