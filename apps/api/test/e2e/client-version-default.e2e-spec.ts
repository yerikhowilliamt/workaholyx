// The client compatibility guard with the minimum the application ships, not a raised one: a
// client that sends the contract's own version, or the minimum, runs its commands. The refusal
// below the minimum is proven with a raised minimum in client-version.e2e-spec.ts.
import type { Type } from '@nestjs/common';
import { CLIENT_VERSION, MIN_CLIENT_VERSION } from '@workaholyx/contracts';
import { MINIMUM_CLIENT_VERSION } from '../../src/common/http/client-version.guard';
import {
  appGet,
  as,
  setupGovernanceApp,
  uniqueName,
  verifiedAccount,
} from '../support/governance-app';

setupGovernanceApp();

describe('the shipped minimum', () => {
  it('is the contract minimum, so a lower value cannot slip in unnoticed', () => {
    // A minimum of 0 would still serve every client the tests send, so the value is read directly.
    const token = MINIMUM_CLIENT_VERSION as unknown as Type<number>;
    expect(appGet(token)).toBe(MIN_CLIENT_VERSION);
  });

  it.each([
    ['the current version', CLIENT_VERSION],
    ['the minimum', MIN_CLIENT_VERSION],
  ])('runs a command from a client at %s', async (_case, version) => {
    const owner = await verifiedAccount();
    const response = await as(owner.token)
      .post('/organizations')
      .set('X-Client-Version', String(version))
      .send({ name: uniqueName() });
    expect(response.status).toBe(201);
  });
});
