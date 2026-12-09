// Imported through the package entry, so the test also proves every name is exported.
import { finalizeAttachmentRequestSchema, removeAttachmentRequestSchema } from '../index.js';

const OPERATION = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const ATTEMPT = '0190a5f2-7c3b-7d4e-8f00-00000000abcd';

describe('finalizeAttachmentRequestSchema', () => {
  it('lowercases the upload attempt ID, which becomes the file ID and part of its object key', () => {
    expect(
      finalizeAttachmentRequestSchema.parse({
        operationId: OPERATION,
        expectedVersion: 0,
        uploadAttemptId: ATTEMPT.toUpperCase(),
      }).uploadAttemptId,
    ).toBe(ATTEMPT);
  });

  it('refuses an attempt ID that is not a UUID and a negative version', () => {
    for (const body of [
      { operationId: OPERATION, expectedVersion: 0, uploadAttemptId: 'x' },
      { operationId: OPERATION, expectedVersion: -1, uploadAttemptId: ATTEMPT },
    ]) {
      expect(finalizeAttachmentRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('removeAttachmentRequestSchema', () => {
  it('takes an operation ID and the card version the client read, and nothing else', () => {
    expect(
      removeAttachmentRequestSchema.safeParse({ operationId: OPERATION, expectedVersion: 3 })
        .success,
    ).toBe(true);
    for (const body of [
      { operationId: OPERATION },
      { operationId: OPERATION, expectedVersion: -1 },
      { operationId: OPERATION, expectedVersion: 1.5 },
      { operationId: 'x', expectedVersion: 0 },
      { operationId: OPERATION, expectedVersion: 0, uploadAttemptId: ATTEMPT },
    ]) {
      expect(removeAttachmentRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});
