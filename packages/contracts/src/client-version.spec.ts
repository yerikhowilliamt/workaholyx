import { CLIENT_VERSION, CLIENT_VERSION_HEADER, MIN_CLIENT_VERSION } from './client-version.js';
import { ERROR_HTTP_STATUS } from './errors.js';

describe('client version', () => {
  it('names the header lower-cased, as Node.js presents it', () => {
    expect(CLIENT_VERSION_HEADER).toBe('x-client-version');
  });

  it('starts both versions at 1', () => {
    expect(CLIENT_VERSION).toBe(1);
    expect(MIN_CLIENT_VERSION).toBe(1);
  });

  it('keeps the current client at or above the minimum, both positive integers', () => {
    for (const version of [CLIENT_VERSION, MIN_CLIENT_VERSION]) {
      expect(Number.isSafeInteger(version) && version > 0).toBe(true);
    }
    expect(CLIENT_VERSION).toBeGreaterThanOrEqual(MIN_CLIENT_VERSION);
  });

  it('refuses an outdated client with 409, not 426', () => {
    expect(ERROR_HTTP_STATUS.CLIENT_OUTDATED).toBe(409);
  });
});
