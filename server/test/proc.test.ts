import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { cpuPercent, parseMeminfo, parseProcStat } from '../src/health/proc.js';
import { VpsSampler } from '../src/health/vps.js';

const stat1 = 'cpu  100 0 100 700 100 0 0 0 0 0\ncpu0 ...';
const stat2 = 'cpu  150 0 150 750 150 0 0 0 0 0\n';

describe('proc parsing', () => {
  it('parses /proc/stat', () => expect(parseProcStat(stat1)).toEqual({ idle: 800, total: 1000 }));
  it('computes CPU %', () => expect(cpuPercent(parseProcStat(stat1), parseProcStat(stat2))).toBe(50));
  it('returns 0 without a delta', () => expect(cpuPercent(parseProcStat(stat1), parseProcStat(stat1))).toBe(0));
  it('parses meminfo', () =>
    expect(parseMeminfo('MemTotal:       8000000 kB\nMemFree: 1 kB\nMemAvailable:   6000000 kB\n')).toEqual({
      totalBytes: 8_192_000_000, availableBytes: 6_144_000_000,
    }));
});

describe('VpsSampler', () => {
  it('degrades to nulls without /proc', async () => {
    const s = await new VpsSampler({ procRoot: '/definitely/missing', diskPath: os.tmpdir() }).sampleOnce();
    expect(s.cpuPercent).toBeNull();
    expect(s.memTotalBytes).toBeNull();
    expect(s.diskTotalBytes).toBeGreaterThan(0);
  });
  it('latest() before sampling is all-null', () => {
    const s = new VpsSampler({ procRoot: '/x', diskPath: '/' }).latest();
    expect(s).toMatchObject({ cpuPercent: null, memTotalBytes: null, diskTotalBytes: null });
    expect(Number.isNaN(Date.parse(s.sampledAt))).toBe(false);
  });
});
