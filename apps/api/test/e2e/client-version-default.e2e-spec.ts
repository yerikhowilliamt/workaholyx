// The client compatibility guard with the minimum the application ships, not a raised one: a
// client that sends the contract's own version, or the minimum, runs its commands. The refusal
// below the minimum is proven with a raised minimum in client-version.e2e-spec.ts.
import { CLIENT_VERSION, MIN_CLIENT_VERSION } from '@workaholyx/contracts';
import { as, setupGovernanceApp, uniqueName, verifiedAccount } from '../support/governance-app';

setupGovernanceApp();

describe('the shipped minimum', () => {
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
