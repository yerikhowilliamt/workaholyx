// Imported through the package entry, so the test also proves every name is exported.
import { finalizeAttachmentRequestSchema, removeAttachmentRequestSchema } from '../index.js';

const OPERATION = '0190a5f2-7c3b-7d4e-8f00-000000000001';
const ATTEMPT = '0190a5f2-7c3b-7d4e-8f00-00000000abcd';
const CONTEXT = 'v1.payload.mac';

describe('finalizeAttachmentRequestSchema', () => {
  it('lowercases the upload attempt ID, which becomes the file ID and part of its object key', () => {
    expect(
      finalizeAttachmentRequestSchema.parse({
        operationId: OPERATION,
        expectedVersion: 0,
        contextRef: CONTEXT,
        uploadAttemptId: ATTEMPT.toUpperCase(),
      }).uploadAttemptId,
    ).toBe(ATTEMPT);
  });

  it('refuses an attempt ID that is not a UUID and a negative version', () => {
    for (const body of [
      { operationId: OPERATION, expectedVersion: 0, contextRef: CONTEXT, uploadAttemptId: 'x' },
      {
        operationId: OPERATION,
        expectedVersion: -1,
        contextRef: CONTEXT,
        uploadAttemptId: ATTEMPT,
      },
    ]) {
      expect(finalizeAttachmentRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('removeAttachmentRequestSchema', () => {
  it('takes an operation ID and the card version the client read, and nothing else', () => {
    expect(
      removeAttachmentRequestSchema.safeParse({
        operationId: OPERATION,
        expectedVersion: 3,
        contextRef: CONTEXT,
      }).success,
    ).toBe(true);
    for (const body of [
      { operationId: OPERATION },
      { operationId: OPERATION, expectedVersion: -1, contextRef: CONTEXT },
      { operationId: OPERATION, expectedVersion: 1.5, contextRef: CONTEXT },
      { operationId: 'x', expectedVersion: 0, contextRef: CONTEXT },
      { operationId: OPERATION, expectedVersion: 0, contextRef: CONTEXT, uploadAttemptId: ATTEMPT },
    ]) {
      expect(removeAttachmentRequestSchema.safeParse(body).success).toBe(false);
    }
  });
});

describe('the context of an attachment command (System Design §4.8.2)', () => {
  it('is required, and a blank or over-long one is refused', () => {
    const finalize = { operationId: OPERATION, expectedVersion: 0, uploadAttemptId: ATTEMPT };
    const remove = { operationId: OPERATION, expectedVersion: 0 };
    for (const contextRef of [undefined, '', 'x'.repeat(513)]) {
      expect(finalizeAttachmentRequestSchema.safeParse({ ...finalize, contextRef }).success).toBe(
        false,
      );
      expect(removeAttachmentRequestSchema.safeParse({ ...remove, contextRef }).success).toBe(
        false,
      );
    }
    expect(
      removeAttachmentRequestSchema.safeParse({ ...remove, contextRef: 'x'.repeat(512) }).success,
    ).toBe(true);
  });
});
