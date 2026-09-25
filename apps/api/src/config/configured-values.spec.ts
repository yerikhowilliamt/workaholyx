import { describe, expect, it } from '@jest/globals';

import { CONFIGURED_VALUES_V1 } from './configured-values.js';

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// Expected values are copied from System Design v1.1 §6.2, not from the code.
describe('CONFIGURED_VALUES_V1 (System Design §6.2)', () => {
  it('is versioned against System Design v1.1', () => {
    expect(CONFIGURED_VALUES_V1.version).toBe('system-design-1.1');
  });

  it('matches the attachment limits (D-16)', () => {
    expect(CONFIGURED_VALUES_V1.attachments).toEqual({
      minBytes: 1,
      maxBytes: 10_000_000,
      maxActivePerCard: 5,
    });
  });

  it('matches the text limits', () => {
    expect(CONFIGURED_VALUES_V1.textLimits).toEqual({
      cardTitle: 200,
      cardDescription: 10_000,
      workSummary: 5_000,
      revisionReason: 5_000,
      cancellationReason: 5_000,
      disputeReason: 5_000,
      expectedOutcome: 5_000,
      decisionReason: 5_000,
      comment: 5_000,
      scopeName: 100,
      scopeDescription: 1_000,
      userName: 100,
      statusDisplayLabel: 40,
    });
  });

  it('matches the session and token lifetimes', () => {
    expect(CONFIGURED_VALUES_V1.sessions).toEqual({
      idleExpiryMs: 7 * DAY,
      absoluteExpiryMs: 30 * DAY,
    });
    expect(CONFIGURED_VALUES_V1.tokens).toEqual({
      emailVerificationMs: 24 * HOUR,
      passwordResetMs: 1 * HOUR,
      googleLinkStateMs: 10 * MINUTE,
      invitationMs: 7 * DAY,
    });
  });

  it('matches the upload, context, operation ID, anchor and realtime values', () => {
    expect(CONFIGURED_VALUES_V1.uploadAttemptMs).toBe(15 * MINUTE);
    expect(CONFIGURED_VALUES_V1.observedContextMs).toBe(15 * MINUTE);
    expect(CONFIGURED_VALUES_V1.operationIds).toEqual({
      maxAgeMs: 24 * HOUR,
      maxFutureMs: 10 * MINUTE,
      receiptRetentionMs: 7 * DAY,
    });
    expect(CONFIGURED_VALUES_V1.windowAnchorGraceMs).toBe(60 * SECOND);
    expect(CONFIGURED_VALUES_V1.realtimeReauthorizationIntervalMs).toBe(30 * SECOND);
  });

  it('matches the timezone fallback and retention values', () => {
    expect(CONFIGURED_VALUES_V1.workspaceTimezoneFallback).toBe('UTC');
    expect(CONFIGURED_VALUES_V1.deletionJournalRetentionMs).toBe(30 * DAY);
    expect(CONFIGURED_VALUES_V1.backupRetentionMs).toBe(7 * DAY);
  });

  it('is deeply frozen', () => {
    expect(Object.isFrozen(CONFIGURED_VALUES_V1)).toBe(true);
    expect(Object.isFrozen(CONFIGURED_VALUES_V1.attachments)).toBe(true);
    expect(Object.isFrozen(CONFIGURED_VALUES_V1.textLimits)).toBe(true);
  });
});
