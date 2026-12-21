import fs from 'node:fs/promises';
import path from 'node:path';
import type { VpsStats } from '@basalt/shared';
import { cpuPercent, parseMeminfo, parseProcStat, type CpuTimes } from './proc.js';

export class VpsSampler {
  private readonly procRoot: string;
  private readonly diskPath: string;
  private readonly intervalMs: number;
  private prevCpu: CpuTimes | null = null;
  private last: VpsStats | null = null;
  private timer: NodeJS.Timeout | null = null;

  constructor(opts: { procRoot: string; diskPath: string; intervalMs?: number }) {
    this.procRoot = opts.procRoot;
    this.diskPath = opts.diskPath;
    this.intervalMs = opts.intervalMs ?? 10_000;
  }

  async sampleOnce(): Promise<VpsStats> {
    const stats: VpsStats = {
      cpuPercent: null, memTotalBytes: null, memUsedBytes: null, diskTotalBytes: null, diskUsedBytes: null,
      sampledAt: new Date().toISOString(),
    };
    try {
      const cur = parseProcStat(await fs.readFile(path.join(this.procRoot, 'stat'), 'utf8'));
      if (this.prevCpu) stats.cpuPercent = cpuPercent(this.prevCpu, cur);
      this.prevCpu = cur;
    } catch { /* no /proc here: leave null */ }
    try {
      const m = parseMeminfo(await fs.readFile(path.join(this.procRoot, 'meminfo'), 'utf8'));
      stats.memTotalBytes = m.totalBytes;
      stats.memUsedBytes = m.totalBytes - m.availableBytes;
    } catch { /* leave null */ }
    try {
      const s = await fs.statfs(this.diskPath);
      stats.diskTotalBytes = s.blocks * s.bsize;
      stats.diskUsedBytes = (s.blocks - s.bfree) * s.bsize;
    } catch { /* leave null */ }
    this.last = stats;
    return stats;
  }

  start(): void {
    if (this.timer) return;
    void this.sampleOnce();
    this.timer = setInterval(() => { void this.sampleOnce(); }, this.intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  latest(): VpsStats {
    return this.last ?? {
      cpuPercent: null, memTotalBytes: null, memUsedBytes: null, diskTotalBytes: null, diskUsedBytes: null,
      sampledAt: new Date().toISOString(),
    };
  }
}
