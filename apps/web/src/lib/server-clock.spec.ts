import { observeServerDate, serverNow } from './server-clock';

const DEVICE = Date.parse('2027-01-10T08:00:00Z');

beforeEach(() => {
  jest.useFakeTimers({ now: DEVICE });
});
afterEach(() => {
  jest.useRealTimers();
});

it('follows the server, whether the device is ahead or behind', () => {
  observeServerDate('Sun, 10 Jan 2027 07:00:00 GMT');
  expect(serverNow()).toEqual(new Date('2027-01-10T07:00:00Z'));
  observeServerDate('Sun, 10 Jan 2027 09:00:00 GMT');
  jest.advanceTimersByTime(5000);
  expect(serverNow()).toEqual(new Date('2027-01-10T09:00:05Z'));
});

it.each([
  ['missing', null],
  ['empty', ''],
  ['broken', 'yesterday'],
])('keeps what it knew when the header is %s', (_name, header) => {
  observeServerDate('Sun, 10 Jan 2027 07:00:00 GMT');
  observeServerDate(header);
  expect(serverNow()).toEqual(new Date('2027-01-10T07:00:00Z'));
});
