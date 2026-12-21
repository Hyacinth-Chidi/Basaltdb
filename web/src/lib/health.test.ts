import { describe, expect, it } from 'vitest';
import { formatConnections, isNew } from './health';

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

describe('formatConnections', () => {
  it('joins current and limit', () => expect(formatConnections(3, 40)).toBe('3 / 40'));
  it('shows a dash for an unknown count', () => expect(formatConnections(null, 40)).toBe('— / 40'));
});
