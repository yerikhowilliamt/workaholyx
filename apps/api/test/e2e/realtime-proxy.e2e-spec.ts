// The connection-attempt limit behind a trusted proxy (System Design §4.1): the peer 127.0.0.1 is
// the proxy here, so the address a client is counted under comes from X-Forwarded-For. A
// separate spec because the trusted proxies are fixed when the application starts.
import { setupGovernanceApp, verifiedAccount } from '../support/governance-app';
import { closeSockets, connectSocket, refusedWith } from '../support/sockets';

jest.setTimeout(60_000);

setupGovernanceApp({ env: () => ({ TRUSTED_PROXY_ADDRESSES: '127.0.0.1' }) });
afterEach(closeSockets);

const via = (forwarded: string): { headers: Record<string, string> } => ({
  headers: { 'X-Forwarded-For': forwarded },
});

it('counts each client under the first untrusted address from the right of X-Forwarded-For', async () => {
  const user = await verifiedAccount();
  for (let attempt = 0; attempt < 60; attempt += 1) {
    expect(await refusedWith(via('203.0.113.7'))).toBe('UNAUTHENTICATED');
  }
  expect(await refusedWith(via('203.0.113.7'))).toBe('RATE_LIMITED');
  expect(await refusedWith({ ...via('203.0.113.7'), token: user.token })).toBe('RATE_LIMITED');
  // Addresses a client puts on the left do not move it to another bucket.
  expect(await refusedWith(via('198.51.100.9, 203.0.113.7'))).toBe('RATE_LIMITED');
  // A trusted hop on the right is skipped.
  expect(await refusedWith(via('203.0.113.7, 127.0.0.1'))).toBe('RATE_LIMITED');
  // Another client behind the same proxy has its own bucket.
  await connectSocket({ ...via('203.0.113.8'), token: user.token });
});
