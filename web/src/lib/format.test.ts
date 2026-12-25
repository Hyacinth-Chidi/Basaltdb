import { describe, expect, it } from 'vitest';
import { formatAuditDetail, formatBytes, formatConnections, formatDate, formatGb, formatPercent, formatUptime, initials, plural, usageRatio } from './format';

const GIB = 1024 ** 3;

describe('formatPercent', () => {
  it('rounds to a whole percent', () => {
    expect(formatPercent(12.4)).toBe('12');
    expect(formatPercent(12.5)).toBe('13');
    expect(formatPercent(0)).toBe('0');
    expect(formatPercent(100)).toBe('100');
  });
  it('shows a dash for a missing value', () => {
    expect(formatPercent(null)).toBe('—');
  });
});

describe('formatGb', () => {
  it('shows binary gigabytes with one decimal', () => {
    expect(formatGb(2.1 * GIB)).toBe('2.1');
    expect(formatGb(12.44 * GIB)).toBe('12.4');
    expect(formatGb(8 * GIB)).toBe('8.0');
    expect(formatGb(0)).toBe('0.0');
    expect(formatGb(512 * 1024 ** 2)).toBe('0.5');
  });
  it('drops a trailing .0 when asked (totals: "/ 8 GB")', () => {
    expect(formatGb(8 * GIB, { trimZero: true })).toBe('8');
    expect(formatGb(7.74 * GIB, { trimZero: true })).toBe('7.7');
    expect(formatGb(39.96 * GIB, { trimZero: true })).toBe('40');
  });
  it('shows a dash for a missing value', () => {
    expect(formatGb(null)).toBe('—');
    expect(formatGb(null, { trimZero: true })).toBe('—');
  });
});

describe('usageRatio', () => {
  it('is used / total', () => {
    expect(usageRatio(2, 8)).toBe(0.25);
    expect(usageRatio(0, 8)).toBe(0);
  });
  it('is null when either side is missing or the total is not positive', () => {
    expect(usageRatio(null, 8)).toBeNull();
    expect(usageRatio(2, null)).toBeNull();
    expect(usageRatio(2, 0)).toBeNull();
  });
});

describe('formatUptime', () => {
  const MIN = 60;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  it('uses days and hours from one day up', () => {
    expect(formatUptime(3 * DAY + 4 * HOUR + 59 * MIN)).toBe('3 d 4 h');
    expect(formatUptime(DAY)).toBe('1 d');
    expect(formatUptime(400 * DAY + HOUR)).toBe('400 d 1 h');
  });
  it('uses hours and minutes under a day', () => {
    expect(formatUptime(5 * HOUR + 12 * MIN + 30)).toBe('5 h 12 m');
    expect(formatUptime(23 * HOUR + 59 * MIN + 59)).toBe('23 h 59 m');
    expect(formatUptime(2 * HOUR)).toBe('2 h');
  });
  it('uses minutes under an hour', () => {
    expect(formatUptime(4 * MIN + 59)).toBe('4 m');
    expect(formatUptime(MIN)).toBe('1 m');
  });
  it('says "< 1 m" for less than a minute', () => {
    expect(formatUptime(59)).toBe('< 1 m');
    expect(formatUptime(0)).toBe('< 1 m');
  });
  it('shows a dash for a missing value', () => {
    expect(formatUptime(null)).toBe('—');
  });
});

describe('formatConnections', () => {
  it('is "current / max"', () => {
    expect(formatConnections(6, 100)).toBe('6 / 100');
    expect(formatConnections(0, 40)).toBe('0 / 40');
  });
  it('shows a dash when either number is missing', () => {
    expect(formatConnections(null, 100)).toBe('—');
    expect(formatConnections(6, null)).toBe('—');
  });
});

describe('plural', () => {
  it('adds an s unless the count is exactly one', () => {
    expect(plural(1, 'other session')).toBe('1 other session');
    expect(plural(2, 'other session')).toBe('2 other sessions');
    expect(plural(0, 'other session')).toBe('0 other sessions');
    expect(plural(1, 'Postgres server')).toBe('1 Postgres server');
  });
});

describe('initials', () => {
  it('takes the first two letters of a one-word name', () => {
    expect(initials('owner')).toBe('OW');
    expect(initials('a')).toBe('A');
  });
  it('takes the first letter of the first two parts', () => {
    expect(initials('john.doe')).toBe('JD');
    expect(initials('mary-jane_watson')).toBe('MJ');
    expect(initials('Ada Lovelace')).toBe('AL');
  });
  it('ignores what follows the @', () => {
    expect(initials('owner@example.com')).toBe('OW');
    expect(initials('john.doe@example.com')).toBe('JD');
  });
  it('is empty for no name', () => {
    expect(initials(null)).toBe('');
    expect(initials('')).toBe('');
  });
});

describe('formatBytes', () => {
  it('picks the unit', () => {
    expect(formatBytes(null)).toBe('—');
    expect(formatBytes(512)).toBe('512 B');
    expect(formatBytes(7 * 1024 ** 2)).toBe('7 MB');
    expect(formatBytes(142 * 1024 ** 2)).toBe('142 MB');
    expect(formatBytes(1.1 * 1024 ** 3)).toBe('1.1 GB');
  });
});

describe('formatDate', () => {
  it('writes month, day and year', () => expect(formatDate('2026-11-02T12:00:00Z')).toBe('Nov 2, 2026'));
});

describe('formatAuditDetail', () => {
  it('writes key: value pairs', () => expect(formatAuditDetail({ via: 'copy' })).toBe('via: copy'));
  it('joins arrays with commas', () =>
    expect(formatAuditDetail({ fields: ['displayName', 'connectionLimit'] })).toBe('fields: displayName, connectionLimit'));
  it('separates several pairs', () => expect(formatAuditDetail({ a: 1, b: true })).toBe('a: 1 · b: true'));
  it('is empty for no detail', () => expect(formatAuditDetail(null)).toBe(''));
});
