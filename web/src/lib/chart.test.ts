import { describe, expect, it } from 'vitest';
import { hourTicks, nearest, segments, yTicks } from './chart';

const at = (...xs: number[]) => xs.map((x) => ({ x, y: 1 }));

describe('segments', () => {
  it('breaks the line where a sample is missing', () => {
    expect(segments(at(0, 5, 10, 25, 30), 5).map((s) => s.map((p) => p.x))).toEqual([[0, 5, 10], [25, 30]]);
    expect(segments([], 5)).toEqual([]);
  });
});

describe('yTicks', () => {
  it('starts at zero and reaches the highest value in round steps', () => {
    expect(yTicks(0)).toEqual([0, 1]);
    expect(yTicks(3)).toEqual([0, 1, 2, 3]);
    expect(yTicks(4)).toEqual([0, 1, 2, 3, 4]);
    expect(yTicks(17)).toEqual([0, 5, 10, 15, 20]);
    expect(yTicks(40)).toEqual([0, 10, 20, 30, 40]);
    expect(yTicks(230)).toEqual([0, 100, 200, 300]);
  });
  it('steps through bytes in whole units', () => {
    const MB = 1024 ** 2;
    expect(yTicks(7.6 * MB, 1024)).toEqual([0, 2 * MB, 4 * MB, 6 * MB, 8 * MB]);
    expect(yTicks(900 * MB, 1024)).toEqual([0, 256 * MB, 512 * MB, 768 * MB, 1024 * MB]);
    for (const max of [1, 1000, 1024, 5 * MB, 1023 * MB, 3.2 * 1024 * MB, 7e13]) {
      const ticks = yTicks(max, 1024);
      expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(max);
      expect(ticks.length).toBeLessThanOrEqual(6);
    }
  });
});

describe('nearest', () => {
  it('finds the closest reading', () => {
    expect(nearest(at(0, 10, 20), 14)).toBe(1);
    expect(nearest(at(0, 10, 20), 900)).toBe(2);
    expect(nearest([], 5)).toBe(-1);
  });
});

describe('hourTicks', () => {
  it('gives whole hours inside the range', () => {
    const from = new Date(2026, 0, 5, 9, 30).getTime();
    const ticks = hourTicks(from, from + 24 * 3_600_000, 6).map((t) => new Date(t).getHours());
    expect(ticks).toEqual([12, 18, 0, 6]);
  });
});
