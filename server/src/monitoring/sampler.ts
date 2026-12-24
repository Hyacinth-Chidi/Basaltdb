import type { HbaLogger } from '../hba/manager.js';
import type { ProjectRow } from '../projects/repo.js';
import type { SampleRepo, Sample } from './repo.js';

const SAMPLE_MS = 60_000;
const PURGE_MS = 6 * 3_600_000;

export interface MetricsSamplerOptions {
  projects: { listReady(): Promise<ProjectRow[]> };
  /** The projects' connections and sizes now; one on a server that can't be asked is left out. */
  figures(rows: ProjectRow[]): Promise<Map<number, { connections: number; sizeBytes: number }>>;
  samples: Pick<SampleRepo, 'add' | 'purge'>;
  logger: HbaLogger; clock?: () => Date; intervalMs?: number;
}

/** Once a minute, writes down every project's connections and size. A round that takes longer than that makes the next one wait its turn. */
export class MetricsSampler {
  private readonly clock: () => Date;
  private timer: NodeJS.Timeout | null = null;
  private underway: Promise<void> | null = null;
  private purgedAt = 0;
  /** A failure is logged when it starts, not every minute while it lasts. */
  private failing = false;

  constructor(private readonly o: MetricsSamplerOptions) {
    this.clock = o.clock ?? (() => new Date());
  }

  start(): void {
    if (this.timer) return;
    void this.tick();
    this.timer = setInterval(() => { void this.tick(); }, this.o.intervalMs ?? SAMPLE_MS);
    this.timer.unref();
  }

  /** Resolves once a round under way is over. */
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.underway;
  }

  /** One round, unless one is still going. Never throws. */
  tick(): Promise<void> {
    this.underway ??= this.round().finally(() => { this.underway = null; });
    return this.underway;
  }

  private async round(): Promise<void> {
    try {
      const rows = await this.o.projects.listReady();
      const figures = await this.o.figures(rows);
      const now = this.clock();
      await this.o.samples.add(now, rows.flatMap((p): Sample[] => {
        const f = figures.get(p.id);
        return f ? [{ projectId: p.id, ...f }] : [];
      }));
      if (now.getTime() - this.purgedAt >= PURGE_MS) {
        await this.o.samples.purge(now);
        this.purgedAt = now.getTime();
      }
      this.failing = false;
    } catch (e) {
      if (!this.failing) this.o.logger.error(`Could not record monitoring samples: ${e instanceof Error ? e.message : String(e)}`);
      this.failing = true;
    }
  }
}
