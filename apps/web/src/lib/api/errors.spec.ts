import { ApiError, errorText, explain } from './errors';

describe('errorText', () => {
  it('chooses the text by code, then by status, then the generic one', () => {
    const byCode = errorText(new ApiError(409, { code: 'EMAIL_ALREADY_REGISTERED' }));
    const byStatus = errorText(new ApiError(409, { code: 'LAST_OWNER' }));
    const generic = errorText(new ApiError(418));
    expect(new Set([byCode, byStatus, generic]).size).toBe(3);
    // A code this version does not know.
    expect(errorText(new ApiError(409))).toBe(byStatus);
    expect(errorText(new ApiError(500, { code: 'INTERNAL_ERROR' }))).toBe(generic);
    // A success with a wrong body.
    expect(errorText(new ApiError(200))).toBe(generic);
    expect(errorText(new TypeError('secret detail'))).toBe(generic);
  });

  it('never shows the message of the API', () => {
    const errors = [{ code: 'FORBIDDEN' as const, field: null, message: 'server words' }];
    expect(errorText(new ApiError(403, { code: 'FORBIDDEN', errors }))).not.toContain('server');
  });

  it('shows neither the request ID nor the cause', () => {
    const details = { requestId: 'request-1', cause: new Error('secret detail') };
    for (const status of [null, 200, 409, 500]) {
      const error = new ApiError(status, details);
      expect(`${errorText(error)} ${error.message}`).not.toMatch(/request-1|secret detail/);
    }
  });

  it.each([
    [0, '1 minute'],
    [1, '1 minute'],
    [60, '1 minute'],
    [61, '2 minutes'],
  ])('says how long to wait: %i seconds', (retryAfter, wait) => {
    expect(errorText(new ApiError(429, { code: 'RATE_LIMITED', retryAfter }))).toBe(
      `Too many attempts. Try again in ${wait}.`,
    );
  });

  it('keeps the wait after the text a route has for a rate limit', async () => {
    const textOf = (retryAfter: number | null) =>
      Promise.reject(new ApiError(429, { code: 'RATE_LIMITED', retryAfter }))
        .catch(explain({ RATE_LIMITED: 'Too many of these.' }))
        .catch(errorText);
    expect(await textOf(120)).toBe('Too many of these. Try again in 2 minutes.');
    expect(await textOf(null)).toBe('Too many of these.');
  });
});

describe('explain', () => {
  it('gives a code the text of its route and leaves every other failure as it is', async () => {
    const texts = { INVALID_CREDENTIALS: 'the text of the route' };
    const textOf = (error: unknown) =>
      Promise.reject(error as Error)
        .catch(explain(texts))
        .catch((thrown: unknown) => {
          expect(thrown).toBe(error);
          return errorText(thrown);
        });
    expect(await textOf(new ApiError(401, { code: 'INVALID_CREDENTIALS' }))).toBe(
      'the text of the route',
    );
    for (const error of [
      new ApiError(429, { code: 'RATE_LIMITED', retryAfter: 60 }),
      new ApiError(null),
      new ApiError(500, { code: 'INTERNAL_ERROR' }),
      new TypeError('x'),
    ]) {
      const before = errorText(error);
      expect(await textOf(error)).toBe(before);
    }
  });

  it('says when a change can have been made although it failed', async () => {
    const explained = (error: ApiError) =>
      Promise.reject(error)
        .catch(explain({ TOKEN_INVALID: 'too late' }, 'not known'))
        .catch(errorText);
    expect(await explained(new ApiError(null))).toBe('not known');
    expect(await explained(new ApiError(502))).toBe('not known');
    expect(await explained(new ApiError(500, { code: 'INTERNAL_ERROR' }))).toBe('not known');
    expect(await explained(new ApiError(400, { code: 'TOKEN_INVALID' }))).toBe('too late');
    expect(await explained(new ApiError(403, { code: 'FORBIDDEN' }))).not.toBe('not known');
  });
});
