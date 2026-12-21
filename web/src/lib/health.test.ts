import { describe, expect, it } from 'vitest';
import { formatProjectConnections, healthLabel, isNew } from './health';

describe('isNew', () => {
  const now = new Date('2026-12-21T12:00:00Z');
  it('is true under 24 hours', () => {
    expect(isNew('2026-12-20T12:00:01Z', now)).toBe(true);
  });
  it('is false at 24 hours and after', () => {
    expect(isNew('2026-12-20T12:00:00Z', now)).toBe(false);
    expect(isNew('2026-12-01T00:00:00Z', now)).toBe(false);
  });
});

describe('formatProjectConnections', () => {
  it('joins current and limit', () => expect(formatProjectConnections(3, 40)).toBe('3 / 40'));
  it('shows a dash for an unknown count', () => expect(formatProjectConnections(null, 40)).toBe('— / 40'));
});

describe('healthLabel', () => {
  it('names each state', () => {
    expect(healthLabel('healthy')).toBe('Healthy');
    expect(healthLabel('warning')).toBe('Warning');
    expect(healthLabel('unreachable')).toBe('Unreachable');
  });
});
