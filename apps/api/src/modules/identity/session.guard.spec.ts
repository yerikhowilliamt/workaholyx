import { randomBytes } from 'node:crypto';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { AppConfig } from '../../common/config/config.module';
import type { PrismaService } from '../../common/database/prisma.service';
import { readSessionToken, SESSION_COOKIE, SessionGuard } from './session.guard';

const token = randomBytes(32).toString('base64url');
const cookie = `${SESSION_COOKIE}=${token}`;

describe('readSessionToken', () => {
  it.each([
    ['alone', cookie],
    ['among other cookies', `a=1; ${cookie}; b=2`],
    ['with spaces and tabs around the pair', `a=1;\t ${cookie} \t;b=2`],
  ])('reads the session cookie %s', (_name, header) => {
    expect(readSessionToken(header)).toBe(token);
  });

  it.each([
    ['a longer name ending in the cookie name', `x${cookie}`],
    ['a longer name starting with the cookie name', `${SESSION_COOKIE}2=${token}`],
    ['the __Secure- prefix', cookie.replace('__Host-', '__Secure-')],
    ['the cookie as the value of another cookie', `other=${cookie}`],
    [
      'whitespace other than space and tab before the name',
      `${String.fromCharCode(0xa0)}${cookie}`,
    ],
  ])('finds no session cookie in %s', (_name, header) => {
    expect(readSessionToken(header)).toBeNull();
  });

  // The guard parses this header before any session exists, and Node accepts up to 16 KiB of
  // headers, so the cost must stay linear. A linear parser needs well under a millisecond.
  it('reads a pair holding 15 000 spaces within 50 ms', () => {
    const padded = `a${' '.repeat(15_000)}b`;
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < 3; run += 1) {
      const started = process.hrtime.bigint();
      expect(readSessionToken(padded)).toBeNull();
      best = Math.min(best, Number(process.hrtime.bigint() - started) / 1e6);
    }

    expect(best).toBeLessThan(50);
  });
});

describe('SessionGuard', () => {
  it('fails closed when the session lookup fails', async () => {
    const handler = (): void => undefined;
    const prisma = { $queryRaw: () => Promise.reject(new Error('fake-database-down')) };
    const config = { values: { sessions: { idleExpirySeconds: 1 } } };
    const guard = new SessionGuard(
      new Reflector(),
      prisma as unknown as PrismaService,
      config as unknown as AppConfig,
    );
    const context = {
      getType: () => 'http',
      getHandler: () => handler,
      getClass: () => SessionGuard,
      switchToHttp: () => ({ getRequest: () => ({ headers: { cookie } }) }),
    } as unknown as ExecutionContext;

    await expect(guard.canActivate(context)).rejects.toThrow('fake-database-down');
  });
});
