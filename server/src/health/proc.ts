export interface CpuTimes { idle: number; total: number }

/** idle = idle + iowait; total = user..steal (first 8 fields) of the aggregate "cpu " line. */
export function parseProcStat(text: string): CpuTimes {
  const line = text.split('\n').find((l) => l.startsWith('cpu '));
  if (!line) throw new Error('no aggregate cpu line in /proc/stat');
  const f = line.trim().split(/\s+/).slice(1, 9).map(Number);
  if (f.length < 5 || f.some((n) => !Number.isFinite(n))) throw new Error('malformed cpu line in /proc/stat');
  return { idle: f[3]! + f[4]!, total: f.reduce((a, b) => a + b, 0) };
}

export function cpuPercent(prev: CpuTimes, cur: CpuTimes): number {
  const total = cur.total - prev.total;
  if (total <= 0) return 0;
  const busy = 1 - (cur.idle - prev.idle) / total;
  return Math.round(Math.min(100, Math.max(0, busy * 100)) * 10) / 10;
}

export function parseMeminfo(text: string): { totalBytes: number; availableBytes: number } {
  const kb = (key: string): number => {
    const m = new RegExp(`^${key}:\\s+(\\d+)\\s*kB`, 'm').exec(text);
    if (!m) throw new Error(`${key} missing from /proc/meminfo`);
    return Number(m[1]) * 1024;
  };
  return { totalBytes: kb('MemTotal'), availableBytes: kb('MemAvailable') };
}
