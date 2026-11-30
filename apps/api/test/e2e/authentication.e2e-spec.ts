// The global session guard through the real AppModule on real PostgreSQL: route marks, the
// strict cookie parser, the 401 and 403 answers, revoked, expired and idle sessions refused
// (V-09, session clause), the touch throttle in database time (times moved with SQL, never
// with sleeps), and no session token in any log line.
import { randomBytes } from 'node:crypto';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Controller, Get, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { errorEnvelopeSchema, successEnvelopeSchema } from '@workaholyx/contracts';
import request, { type Response } from 'supertest';
import { z } from 'zod';
import { AppModule } from '../../src/app.module';
import { AppConfig, parseEnvironment } from '../../src/common/config/config.module';
import { CONFIGURED_VALUES } from '../../src/common/config/configured-values';
import { AllowUnverified, Public } from '../../src/common/http/route-access';
import { uuidv7 } from '../../src/common/ids/uuidv7';
import { ApiLogger, createJsonLogger } from '../../src/common/logging/logger.module';
import { registerRequestId } from '../../src/common/middleware/request-id.middleware';
import { CurrentUser, SESSION_COOKIE } from '../../src/modules/identity/session.guard';
import {
  createSession,
  type FoundSession,
  revokeSession,
  SESSION_TOUCH_INTERVAL_SECONDS,
} from '../../src/modules/identity/sessions';
import { connectTestDatabase, type TestDatabase, workerKey } from '../integration/database';

const IDLE = CONFIGURED_VALUES.sessions.idleExpirySeconds;

// Only this test module knows these controllers.
@Controller('auth-test')
class AuthTestController {
  @Get('required')
  required(@CurrentUser() user: FoundSession) {
    return user;
  }

  @Get('unverified')
  @AllowUnverified()
  unverified(@CurrentUser() user: FoundSession) {
    return user;
  }

  @Get('public')
  @Public()
  open() {
    return { result: 'open' };
  }

  @Get('public-user')
  @Public()
  publicUser(@CurrentUser() user: FoundSession) {
    return user;
  }

  @Get('boom')
  boom(): never {
    throw new Error('fake-handler-failure');
  }
}

@AllowUnverified()
@Controller('auth-test-unverified-class')
class UnverifiedClassController {
  @Get('me')
  me(@CurrentUser() user: FoundSession) {
    return user;
  }
}

@Public()
@Controller('auth-test-public-class')
class PublicClassController {
  @Get('open')
  @AllowUnverified()
  open() {
    return { result: 'open' };
  }
}

// No mark anywhere: the guard must still close it.
@Controller('auth-test-unmarked')
class UnmarkedController {
  @Get('open')
  open() {
    return { result: 'open' };
  }
}

const userSchema = z.strictObject({
  userId: z.uuid(),
  sessionId: z.uuid(),
  emailVerified: z.boolean(),
});
const openSchema = z.strictObject({ result: z.literal('open') });

let db: TestDatabase;
let app: INestApplication<Server>;
let server: Server;
let closed = false;
const transcript: string[] = [];
/** Every session token a test created; none may reach a log line. */
const issuedTokens: string[] = [];

beforeAll(async () => {
  db = await connectTestDatabase(`e2e_${workerKey()}`);
  const logger = new ApiLogger(
    createJsonLogger({
      write: (line: string) => {
        transcript.push(line);
      },
    }),
  );
  const config = new AppConfig(
    parseEnvironment({ ...process.env, DATABASE_URL: db.url }),
    CONFIGURED_VALUES,
  );
  const module = await Test.createTestingModule({
    imports: [AppModule],
    controllers: [
      AuthTestController,
      UnverifiedClassController,
      PublicClassController,
      UnmarkedController,
    ],
  })
    .overrideProvider(AppConfig)
    .useValue(config)
    .overrideProvider(ApiLogger)
    .useValue(logger)
    .compile();
  app = module.createNestApplication<INestApplication<Server>>({ logger });
  registerRequestId(app);
  await app.listen(0, '127.0.0.1');
  server = app.getHttpServer();
});

afterAll(async () => {
  if (!closed) await app.close();
  await db.disconnect();
});

async function createUser(verified: boolean): Promise<string> {
  const id = uuidv7();
  await db.prisma.user.create({
    data: {
      id,
      email: `user-${id}@example.test`,
      name: 'Test User',
      emailVerifiedAt: verified ? new Date() : null,
    },
  });
  return id;
}

interface TestSession {
  readonly userId: string;
  readonly id: string;
  readonly token: string;
}

async function signedIn(verified = true): Promise<TestSession> {
  const userId = await createUser(verified);
  const { id, token } = await createSession(db.prisma, { values: CONFIGURED_VALUES }, userId);
  issuedTokens.push(token);
  return { userId, id, token };
}

const cookie = (token: string): string => `${SESSION_COOKIE}=${token}`;

/** Sets last_seen_at to `seconds` before the database's now(). */
async function lastSeenAgo(id: string, seconds: number): Promise<void> {
  await db.prisma.$executeRaw`
    UPDATE sessions SET last_seen_at = now() - ${seconds}::integer * interval '1 second'
     WHERE id = ${id}::uuid`;
}

/** How long ago, in database time, last_seen_at was moved, and whether it is still creation. */
async function lastSeen(id: string): Promise<{ ageSeconds: number; isCreation: boolean }> {
  const [row] = await db.prisma.$queryRaw<{ ageSeconds: number; isCreation: boolean }[]>`
    SELECT extract(epoch FROM now() - last_seen_at)::float8 AS "ageSeconds",
           last_seen_at = created_at AS "isCreation"
      FROM sessions WHERE id = ${id}::uuid`;
  if (row === undefined) throw new Error('No session row.');
  return row;
}

function expectError(response: Response, code: 'UNAUTHENTICATED' | 'EMAIL_NOT_VERIFIED'): void {
  const status = code === 'UNAUTHENTICATED' ? 401 : 403;
  expect(response.status).toBe(status);
  const body = errorEnvelopeSchema.parse(response.body);
  expect(body).toMatchObject({ data: null, code, status, errors: [{ code, field: null }] });
  expect(response.headers['set-cookie']).toBeUndefined();
}

function expectUser(response: Response, session: TestSession, emailVerified: boolean): void {
  expect(response.status).toBe(200);
  const body = successEnvelopeSchema(userSchema).parse(response.body);
  expect(body.data).toEqual({ userId: session.userId, sessionId: session.id, emailVerified });
  expect(response.headers['set-cookie']).toBeUndefined();
}

const get = (path: string, cookieHeader?: string) => {
  const call = request(server).get(path);
  return cookieHeader === undefined ? call : call.set('Cookie', cookieHeader);
};

/** A raw request, for the Cookie header sent twice (supertest cannot express that). */
function rawGet(path: string, cookies: string[]): Promise<{ status: number; body: unknown }> {
  const { port } = server.address() as AddressInfo;
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.1', port, path, headers: { cookie: cookies } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => chunks.push(chunk));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            body: JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown,
          });
        });
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('without a valid session', () => {
  it('answers 401 without a cookie', async () => {
    expectError(await get('/auth-test/required'), 'UNAUTHENTICATED');
  });

  it('answers 401 for a well-formed token that matches no session', async () => {
    const unknown = randomBytes(32).toString('base64url');
    expectError(await get('/auth-test/required', cookie(unknown)), 'UNAUTHENTICATED');
  });

  it.each([
    ['an empty value', () => ''],
    ['a quoted value', (token: string) => `"${token}"`],
    ['one character short', (token: string) => token.slice(1)],
    ['one character long', (token: string) => `${token}A`],
    ['padding', (token: string) => `${token.slice(0, 42)}=`],
    ['a standard base64 character', (token: string) => `+${token.slice(1)}`],
    ['a slash', (token: string) => `/${token.slice(1)}`],
    ['a percent-encoded character', (token: string) => `%41${token.slice(1)}`],
  ])('answers 401 for a malformed value: %s', async (_name, malform) => {
    const session = await signedIn();
    expectError(
      await get('/auth-test/required', cookie(malform(session.token))),
      'UNAUTHENTICATED',
    );
  });

  it.each([
    ['another letter case', (token: string) => `__host-workaholyx-session=${token}`],
    ['no __Host- prefix', (token: string) => `workaholyx-session=${token}`],
    ['a space before =', (token: string) => `${SESSION_COOKIE} =${token}`],
    ['the name twice', (token: string) => `${cookie(token)}; ${cookie(token)}`],
  ])('answers 401 for a cookie with %s', async (_name, header) => {
    const session = await signedIn();
    expectError(await get('/auth-test/required', header(session.token)), 'UNAUTHENTICATED');
  });

  it('answers 401 for the session cookie in two Cookie headers', async () => {
    const session = await signedIn();
    const response = await rawGet('/auth-test/required', [
      cookie(session.token),
      cookie(session.token),
    ]);
    expect(response.status).toBe(401);
    expect(errorEnvelopeSchema.parse(response.body).code).toBe('UNAUTHENTICATED');
  });

  it('answers 401 for a revoked session', async () => {
    const session = await signedIn();
    expectUser(await get('/auth-test/required', cookie(session.token)), session, true);

    expect(await revokeSession(db.prisma, session.id)).toBe(true);

    expectError(await get('/auth-test/required', cookie(session.token)), 'UNAUTHENTICATED');
  });

  it('answers 401 for a session past its absolute expiry', async () => {
    const session = await signedIn();
    await db.prisma.$executeRaw`
      UPDATE sessions SET expires_at = now() - interval '1 second' WHERE id = ${session.id}::uuid`;
    expectError(await get('/auth-test/required', cookie(session.token)), 'UNAUTHENTICATED');
  });

  it('answers 401 for an idle session and does not revive it', async () => {
    const session = await signedIn();
    await lastSeenAgo(session.id, IDLE + 1);

    expectError(await get('/auth-test/required', cookie(session.token)), 'UNAUTHENTICATED');
    expect((await lastSeen(session.id)).ageSeconds).toBeGreaterThanOrEqual(IDLE + 1);
  });

  it('closes a route that carries no mark', async () => {
    expectError(await get('/auth-test-unmarked/open'), 'UNAUTHENTICATED');
  });
});

describe('with a valid session', () => {
  it('answers 200 with the user, session and verification state', async () => {
    const session = await signedIn();
    expectUser(await get('/auth-test/required', cookie(session.token)), session, true);
  });

  it('ignores other cookies around the session cookie', async () => {
    const session = await signedIn();
    const header = `theme=dark; ${cookie(session.token)};\tlocale=en; flag`;
    expectUser(await get('/auth-test/required', header), session, true);
  });

  it('finds the session cookie when another cookie comes in a second Cookie header', async () => {
    const session = await signedIn();
    const response = await rawGet('/auth-test/required', ['theme=dark', cookie(session.token)]);
    expect(response.status).toBe(200);
    expect(successEnvelopeSchema(userSchema).parse(response.body).data.sessionId).toBe(session.id);
  });

  it('lets a verified user through an @AllowUnverified() route', async () => {
    const session = await signedIn();
    expectUser(await get('/auth-test/unverified', cookie(session.token)), session, true);
  });

  it('answers 500 when a @Public() route asks for the current user', async () => {
    const session = await signedIn();
    const response = await get('/auth-test/public-user', cookie(session.token));
    expect(response.status).toBe(500);
    expect(errorEnvelopeSchema.parse(response.body).code).toBe('INTERNAL_ERROR');
  });
});

describe('an unverified email', () => {
  it('answers 403 EMAIL_NOT_VERIFIED on a route without a mark', async () => {
    const session = await signedIn(false);
    expectError(await get('/auth-test/required', cookie(session.token)), 'EMAIL_NOT_VERIFIED');
  });

  it('answers 200 on a method marked @AllowUnverified()', async () => {
    const session = await signedIn(false);
    expectUser(await get('/auth-test/unverified', cookie(session.token)), session, false);
  });

  it('answers 200 on a controller marked @AllowUnverified()', async () => {
    const session = await signedIn(false);
    expectUser(await get('/auth-test-unverified-class/me', cookie(session.token)), session, false);
  });

  it('still needs a session on an @AllowUnverified() route', async () => {
    expectError(await get('/auth-test-unverified-class/me'), 'UNAUTHENTICATED');
  });
});

describe('public routes', () => {
  it('answer without a cookie', async () => {
    const response = await get('/auth-test/public').expect(200);
    expect(successEnvelopeSchema(openSchema).parse(response.body).data).toEqual({
      result: 'open',
    });
  });

  it('ignore a malformed cookie, the name twice and a revoked session', async () => {
    const session = await signedIn();
    await revokeSession(db.prisma, session.id);
    for (const header of [
      cookie('not-a-token'),
      `${cookie(session.token)}; ${cookie(session.token)}`,
      cookie(session.token),
    ]) {
      await get('/auth-test/public', header).expect(200);
    }
  });

  it('answer an unverified user', async () => {
    const session = await signedIn(false);
    await get('/auth-test/public', cookie(session.token)).expect(200);
  });

  it('take @Public() on the controller over @AllowUnverified() on the method', async () => {
    await get('/auth-test-public-class/open').expect(200);
  });
});

describe('touch throttle', () => {
  it('leaves last_seen_at of a new session at its creation', async () => {
    const session = await signedIn();
    await get('/auth-test/required', cookie(session.token)).expect(200);
    expect((await lastSeen(session.id)).isCreation).toBe(true);
  });

  it('leaves last_seen_at alone while the interval has not passed', async () => {
    const session = await signedIn();
    const within = SESSION_TOUCH_INTERVAL_SECONDS - 100;
    await lastSeenAgo(session.id, within);

    await get('/auth-test/required', cookie(session.token)).expect(200);

    expect((await lastSeen(session.id)).ageSeconds).toBeGreaterThanOrEqual(within);
  });

  it('moves last_seen_at to database time once the interval has passed', async () => {
    const session = await signedIn();
    await lastSeenAgo(session.id, SESSION_TOUCH_INTERVAL_SECONDS + 1);

    await get('/auth-test/required', cookie(session.token)).expect(200);

    const { ageSeconds, isCreation } = await lastSeen(session.id);
    expect(isCreation).toBe(false);
    expect(ageSeconds).toBeLessThan(60);
  });

  it('commits the touch on its own, so a failing handler does not undo it', async () => {
    const session = await signedIn();
    await lastSeenAgo(session.id, SESSION_TOUCH_INTERVAL_SECONDS + 1);

    await get('/auth-test/boom', cookie(session.token)).expect(500);

    expect((await lastSeen(session.id)).ageSeconds).toBeLessThan(60);
  });

  it('touches the session of an unverified user refused with 403', async () => {
    const session = await signedIn(false);
    await lastSeenAgo(session.id, SESSION_TOUCH_INTERVAL_SECONDS + 1);

    expectError(await get('/auth-test/required', cookie(session.token)), 'EMAIL_NOT_VERIFIED');

    expect((await lastSeen(session.id)).ageSeconds).toBeLessThan(60);
  });
});

describe('logs', () => {
  // Runs last: closing the application flushes every completion line first.
  it('contain the refusals but no session token', async () => {
    await app.close();
    closed = true;
    const raw = transcript.join('');
    const lines = raw
      .split('\n')
      .filter((line) => line !== '')
      .map((line) => JSON.parse(line) as Record<string, unknown>);

    const refused = lines.filter((line) => line.event === 'http.exception').map((l) => l.code);
    expect(refused).toEqual(expect.arrayContaining(['UNAUTHENTICATED', 'EMAIL_NOT_VERIFIED']));
    expect(issuedTokens.length).toBeGreaterThan(20);
    for (const token of issuedTokens) expect(raw).not.toContain(token);
    expect(raw).not.toContain(SESSION_COOKIE);
  });
});
