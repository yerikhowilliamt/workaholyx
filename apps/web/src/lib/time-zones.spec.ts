import { startingTimeZone, timeZones } from './time-zones';

describe('startingTimeZone', () => {
  it.each([
    ['Asia/Jakarta', 'Asia/Jakarta'],
    ['utc', 'UTC'],
    ['+07:00', 'UTC'],
    ['Etc/Unknown', 'UTC'],
    ['', 'UTC'],
  ])('starts %j as %s', (zone, start) => {
    expect(startingTimeZone(zone)).toBe(start);
  });

  it("takes this runtime's zone when none is given", () => {
    expect(startingTimeZone()).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone);
  });
});

describe('timeZones', () => {
  it('always lists UTC and the chosen zone, each once', () => {
    // A name the runtime's own list does not use.
    const zones = timeZones('Asia/Kolkata');
    expect(zones).toContain('Asia/Kolkata');
    expect(zones).toContain('UTC');
    expect(zones).toContain('Europe/Berlin');
    expect(new Set(timeZones('UTC')).size).toBe(timeZones('UTC').length);
  });
});
