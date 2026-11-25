import { createRemoteJWKSet, type JWTVerifyGetKey } from 'jose';
import {
  fakeSubject,
  GOOGLE_CLIENT_ID,
  localGoogleKeySet,
  OTHER_CLIENT_ID,
  serveGoogleKeySet,
  signGoogleIdToken,
  unsignedGoogleIdToken,
} from '../../../test/support/google-id-tokens';
import {
  GOOGLE_JWKS_URL,
  GOOGLE_KEY_SET,
  googleKeySetProvider,
  type GoogleClaims,
  verifyGoogleIdToken,
} from './google-id-token';

// No test here calls Google: the key set is local, or served by a server on 127.0.0.1.

const NONCE = 'fake-nonce-for-tests-0000000000000000000000';

let keySet: JWTVerifyGetKey;

beforeAll(async () => {
  keySet = await localGoogleKeySet();
});

const verify = (idToken: string, nonce: 'required' | 'ignored' = 'ignored') =>
  verifyGoogleIdToken(idToken, { keySet, clientId: GOOGLE_CLIENT_ID, nonce });

describe('verifyGoogleIdToken: a valid token', () => {
  it('returns the claims', async () => {
    const sub = fakeSubject();
    const token = await signGoogleIdToken({
      sub,
      email: 'someone@gmail.test',
      email_verified: true,
      hd: 'example.test',
      name: 'Fake Person',
      nonce: NONCE,
    });
    const expected: GoogleClaims = {
      sub,
      email: 'someone@gmail.test',
      emailVerified: true,
      hd: 'example.test',
      name: 'Fake Person',
      nonce: NONCE,
    };
    expect(await verify(token)).toEqual(expected);
  });

  it('returns null for the claims the token lacks', async () => {
    const sub = fakeSubject();
    const token = await signGoogleIdToken({ sub, omit: ['email', 'email_verified'] });
    expect(await verify(token)).toEqual({
      sub,
      email: null,
      emailVerified: false,
      hd: null,
      name: null,
      nonce: null,
    });
  });

  it('accepts both issuer forms', async () => {
    for (const iss of ['accounts.google.com', 'https://accounts.google.com']) {
      expect(await verify(await signGoogleIdToken({ iss }))).not.toBeNull();
    }
  });

  it('takes email_verified as true only for the boolean true', async () => {
    for (const value of ['true', 'TRUE', '1']) {
      const claims = await verify(await signGoogleIdToken({ email_verified: value }));
      expect(claims?.emailVerified).toBe(false);
    }
    const claims = await verify(await signGoogleIdToken({ email_verified: false }));
    expect(claims?.emailVerified).toBe(false);
  });
});

describe('verifyGoogleIdToken: each invalid token gives null', () => {
  it('rejects a signature made with another key under the same key ID', async () => {
    expect(await verify(await signGoogleIdToken({}, 'forged'))).toBeNull();
  });

  it('rejects a key ID the key set does not hold', async () => {
    expect(await verify(await signGoogleIdToken({}, 'unknown'))).toBeNull();
  });

  it('rejects a wrong issuer', async () => {
    for (const iss of ['https://evil.example.test', 'http://accounts.google.com', '']) {
      expect(await verify(await signGoogleIdToken({ iss }))).toBeNull();
    }
    expect(await verify(await signGoogleIdToken({ omit: ['iss'] }))).toBeNull();
  });

  it('rejects a wrong audience', async () => {
    expect(await verify(await signGoogleIdToken({ aud: OTHER_CLIENT_ID }))).toBeNull();
    expect(await verify(await signGoogleIdToken({ omit: ['aud'] }))).toBeNull();
  });

  it('rejects an audience list, even one that contains the client ID', async () => {
    expect(await verify(await signGoogleIdToken({ aud: [GOOGLE_CLIENT_ID] }))).toBeNull();
    expect(
      await verify(await signGoogleIdToken({ aud: [GOOGLE_CLIENT_ID, OTHER_CLIENT_ID] })),
    ).toBeNull();
    expect(await verify(await signGoogleIdToken({ aud: GOOGLE_CLIENT_ID }))).not.toBeNull();
  });

  it('rejects an expired token, with no clock tolerance', async () => {
    expect(await verify(await signGoogleIdToken({ expiresIn: -1 }))).toBeNull();
    expect(await verify(await signGoogleIdToken({ expiresIn: -30 }))).toBeNull();
    expect(await verify(await signGoogleIdToken({ omit: ['exp'] }))).toBeNull();
  });

  it('rejects a token without a subject', async () => {
    expect(await verify(await signGoogleIdToken({ omit: ['sub'] }))).toBeNull();
    expect(await verify(await signGoogleIdToken({ sub: '' }))).toBeNull();
  });

  it('rejects an algorithm other than RS256, even one the key could verify', async () => {
    const open = await localGoogleKeySet(false);
    const options = { keySet: open, clientId: GOOGLE_CLIENT_ID, nonce: 'ignored' } as const;
    const token = await signGoogleIdToken({}, 'rs384');
    // The key set does not pin an algorithm, so only the verifier's own list refuses it.
    expect(await verifyGoogleIdToken(token, options)).toBeNull();
    expect(await verifyGoogleIdToken(await signGoogleIdToken({}), options)).not.toBeNull();
  });

  it('rejects alg none', async () => {
    expect(await verify(unsignedGoogleIdToken())).toBeNull();
  });

  it('rejects a malformed token', async () => {
    const valid = await signGoogleIdToken();
    const [header = '', payload = ''] = valid.split('.');
    for (const bad of [
      'not-a-jwt',
      'a.b.c',
      '..',
      '.',
      `${header}.${payload}`,
      `${header}.${payload}.`,
      `${header}.${payload}.!!!`,
      `${header}.not json.${valid.split('.')[2] ?? ''}`,
      'é.é.é',
      valid.slice(0, -4),
      ` ${valid}`,
    ]) {
      expect(await verify(bad)).toBeNull();
    }
  });
});

describe('verifyGoogleIdToken: the nonce', () => {
  it('is required when the caller asks for it', async () => {
    expect(await verify(await signGoogleIdToken({}), 'required')).toBeNull();
    expect(await verify(await signGoogleIdToken({ nonce: '' }), 'required')).toBeNull();
    expect((await verify(await signGoogleIdToken({ nonce: NONCE }), 'required'))?.nonce).toBe(
      NONCE,
    );
  });

  it('is ignored when the caller does not ask for it', async () => {
    expect(await verify(await signGoogleIdToken({}), 'ignored')).not.toBeNull();
    expect((await verify(await signGoogleIdToken({ nonce: NONCE }), 'ignored'))?.nonce).toBe(NONCE);
  });
});

describe('verifyGoogleIdToken: failures leave no trace', () => {
  it('writes nothing to the console or the standard streams, whichever way it fails', async () => {
    const sub = fakeSubject();
    const writes = [
      jest.spyOn(process.stdout, 'write'),
      jest.spyOn(process.stderr, 'write'),
      jest.spyOn(console, 'log'),
      jest.spyOn(console, 'info'),
      jest.spyOn(console, 'warn'),
      jest.spyOn(console, 'error'),
      jest.spyOn(console, 'debug'),
    ];
    const results = await Promise.all([
      verify(await signGoogleIdToken({ sub }, 'forged')),
      verify(await signGoogleIdToken({ sub, aud: OTHER_CLIENT_ID })),
      verify(await signGoogleIdToken({ sub, expiresIn: -5 })),
      verify(unsignedGoogleIdToken({ sub })),
      verify('not-a-jwt'),
    ]);
    expect(results).toEqual([null, null, null, null, null]);
    for (const spy of writes) expect(spy).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });
});

describe('verifyGoogleIdToken: a remote key set', () => {
  it('verifies a token against keys fetched over HTTP, and reuses them', async () => {
    const server = await serveGoogleKeySet();
    try {
      const remote = createRemoteJWKSet(server.url);
      const options = { keySet: remote, clientId: GOOGLE_CLIENT_ID, nonce: 'ignored' } as const;
      expect(await verifyGoogleIdToken(await signGoogleIdToken(), options)).not.toBeNull();
      expect(await verifyGoogleIdToken(await signGoogleIdToken(), options)).not.toBeNull();
      expect(await verifyGoogleIdToken(await signGoogleIdToken({}, 'forged'), options)).toBeNull();
      // Cached after the first fetch.
      expect(server.requests()).toBe(1);
    } finally {
      await server.close();
    }
  });

  it.each([
    ['answers 500', 500],
    ['answers 200 with a body that is not a key set', 'invalid'],
    ['never answers', 'hang'],
    ['is not listening', 'closed'],
  ] as const)(
    'throws, and does not answer null, when the key endpoint %s',
    async (_name, behavior) => {
      const server = await serveGoogleKeySet(behavior === 'closed' ? 200 : behavior);
      if (behavior === 'closed') await server.close();
      try {
        const options = {
          keySet: createRemoteJWKSet(server.url, { timeoutDuration: 150 }),
          clientId: GOOGLE_CLIENT_ID,
          nonce: 'ignored',
        } as const;
        await expect(verifyGoogleIdToken(await signGoogleIdToken(), options)).rejects.toThrow();
        // Whatever the token: an unreachable key endpoint is never reported as a bad credential.
        await expect(
          verifyGoogleIdToken(await signGoogleIdToken({}, 'forged'), options),
        ).rejects.toThrow();
      } finally {
        if (behavior !== 'closed') await server.close();
      }
    },
  );
});

describe('the default key set', () => {
  it("is Google's published key endpoint, and nothing is fetched until a token is verified", () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    expect(GOOGLE_JWKS_URL).toBe('https://www.googleapis.com/oauth2/v3/certs');
    expect(googleKeySetProvider).toMatchObject({ provide: GOOGLE_KEY_SET });
    const factory = (googleKeySetProvider as { useFactory: () => unknown }).useFactory;
    expect(typeof factory()).toBe('function');
    expect(fetchSpy).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });
});
