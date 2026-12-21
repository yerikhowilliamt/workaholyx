import {
  ATTACHMENT_DOWNLOAD_LIMIT,
  ATTACHMENT_UPLOAD_LIMIT,
} from '../src/modules/discussion/attachments.controller';
import { CARD_WRITE_LIMIT } from '../src/modules/cards/cards.controller';
import {
  RATES,
  TRANSPORT_OPTIONS,
  assertLoopback,
  hourlyBudget,
  parseTransport,
} from './driver.ts';

const perHour = (limit: { limit: number; windowSeconds: number }): number =>
  limit.limit * (3600 / limit.windowSeconds);

describe('the load mix', () => {
  it.each([true, false])('mix stays inside the rate limits (owner: %s)', (owner) => {
    const budget = hourlyBudget(RATES, owner);
    expect(budget.cardWrite).toBeLessThanOrEqual(perHour(CARD_WRITE_LIMIT));
    expect(budget.upload).toBeLessThanOrEqual(perHour(ATTACHMENT_UPLOAD_LIMIT));
    expect(budget.download).toBeLessThanOrEqual(perHour(ATTACHMENT_DOWNLOAD_LIMIT));
  });

  it('the budget counts the commands an owner adds', () => {
    expect(hourlyBudget(RATES, true).cardWrite).toBeGreaterThan(
      hourlyBudget(RATES, false).cardWrite,
    );
  });
});

describe('the target', () => {
  it.each(['http://127.0.0.1:8080', 'http://localhost:8080', 'http://[::1]:8080'])(
    'accepts %s',
    (url) => {
      expect(() => {
        assertLoopback(url);
      }).not.toThrow();
    },
  );

  it.each([
    'https://api.example.com',
    'http://10.0.0.5:8080',
    'http://127.0.0.1.example.com',
    'not a url',
  ])('refuses a non-loopback target: %s', (url) => {
    expect(() => {
      assertLoopback(url);
    }).toThrow('on this machine');
  });
});

describe('the transport', () => {
  it('reads websocket and polling and refuses anything else', () => {
    expect(parseTransport('websocket')).toBe('websocket');
    expect(parseTransport('polling')).toBe('polling');
    for (const name of ['Polling', 'websocket,polling', '']) {
      expect(() => parseTransport(name)).toThrow('--transport must be websocket or polling');
    }
  });

  it('keeps polling on long-polling with the cookie jar, so a sticky cookie returns on each poll', () => {
    expect(TRANSPORT_OPTIONS.polling).toEqual({ transports: ['polling'], withCredentials: true });
    expect(TRANSPORT_OPTIONS.websocket).toEqual({
      transports: ['websocket'],
      withCredentials: false,
    });
  });
});
