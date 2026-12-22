import { afterEach, describe, expect, it } from 'vitest';
import { lastSlot, nextRun, parseHhmm } from '../src/backups/schedule.js';

/** A local wall-clock time in the test process's time zone. */
const local = (y: number, mo: number, d: number, h: number, m: number): Date => new Date(y, mo - 1, d, h, m);

describe('schedule', () => {
  const tz = process.env.TZ;
  afterEach(() => {
    if (tz === undefined) delete process.env.TZ;
    else process.env.TZ = tz;
  });

  it('nextRun at 02:59 is today 03:00', () => {
    expect(nextRun(local(2026, 12, 22, 2, 59), '03:00')).toEqual(local(2026, 12, 22, 3, 0));
  });

  it('at 03:00 is tomorrow 03:00', () => {
    expect(nextRun(local(2026, 12, 22, 3, 0), '03:00')).toEqual(local(2026, 12, 23, 3, 0));
  });

  it('at 23:00 is tomorrow', () => {
    expect(nextRun(local(2026, 12, 22, 23, 0), '03:00')).toEqual(local(2026, 12, 23, 3, 0));
    // Across the end of a month and of a year.
    expect(nextRun(local(2026, 12, 31, 23, 0), '03:00')).toEqual(local(2027, 1, 1, 3, 0));
  });

  it('parseHhmm rejects 24:00, 3:00 and 03:60', () => {
    expect(parseHhmm('24:00')).toBeNull();
    expect(parseHhmm('3:00')).toBeNull();
    expect(parseHhmm('03:60')).toBeNull();
    expect(parseHhmm('03:00 ')).toBeNull();
    expect(parseHhmm('')).toBeNull();
    expect(parseHhmm('00:00')).toEqual({ h: 0, m: 0 });
    expect(parseHhmm('23:59')).toEqual({ h: 23, m: 59 });
    expect(parseHhmm('03:00')).toEqual({ h: 3, m: 0 });
  });

  it('nextRun and lastSlot refuse a time that is not HH:MM', () => {
    expect(() => nextRun(local(2026, 12, 22, 2, 0), '24:00')).toThrow(/HH:MM/);
    expect(() => lastSlot(local(2026, 12, 22, 2, 0), '3:00')).toThrow(/HH:MM/);
  });

  it('lastSlot is the most recent HH:MM at or before now', () => {
    expect(lastSlot(local(2026, 12, 22, 3, 0), '03:00')).toEqual(local(2026, 12, 22, 3, 0));
    expect(lastSlot(local(2026, 12, 22, 10, 0), '03:00')).toEqual(local(2026, 12, 22, 3, 0));
    expect(lastSlot(local(2026, 12, 22, 2, 59), '03:00')).toEqual(local(2026, 12, 21, 3, 0));
    expect(lastSlot(local(2027, 1, 1, 1, 0), '03:00')).toEqual(local(2026, 12, 31, 3, 0));
  });

  it('in Europe/Berlin on the night of 2027-03-28, 02:30 (inside the DST gap) runs at the first valid instant after it', () => {
    process.env.TZ = 'Europe/Berlin';
    // The clocks jump from 02:00 CET (UTC+1) to 03:00 CEST (UTC+2), at 01:00 UTC; 02:30 doesn't exist that night.
    expect(new Date('2027-03-28T01:00:00Z').getHours()).toBe(3);
    expect(new Date('2027-03-28T00:59:00Z').getHours()).toBe(1);

    const midnight = new Date('2027-03-27T23:00:00Z'); // 00:00 CET
    expect(nextRun(midnight, '02:30').toISOString()).toBe('2027-03-28T01:00:00.000Z'); // 03:00 CEST
    expect(lastSlot(new Date('2027-03-28T01:30:00Z'), '02:30').toISOString()).toBe('2027-03-28T01:00:00.000Z');
    // Run once: the next one is the following night's 02:30 CEST.
    expect(nextRun(new Date('2027-03-28T01:00:00Z'), '02:30').toISOString()).toBe('2027-03-29T00:30:00.000Z');
    // The night before, 02:30 CET exists.
    expect(nextRun(new Date('2027-03-26T23:00:00Z'), '02:30').toISOString()).toBe('2027-03-27T01:30:00.000Z');
  });

  it('in Europe/Berlin on the night the clocks go back, a time that occurs twice runs once', () => {
    process.env.TZ = 'Europe/Berlin';
    // 2027-10-31: 03:00 CEST becomes 02:00 CET (at 01:00 UTC); 02:30 happens at 00:30 UTC and again at 01:30 UTC.
    const first = nextRun(new Date('2027-10-30T22:00:00Z'), '02:30');
    expect(first.toISOString()).toBe('2027-10-31T00:30:00.000Z');
    expect(nextRun(first, '02:30').toISOString()).toBe('2027-11-01T01:30:00.000Z');
  });
});
