import type { NightlySummary } from '@basalt/shared';
import type { HbaLogger } from '../hba/manager.js';
import type { ProjectRepo, ProjectRow } from '../projects/repo.js';
import type { BackupRepo, NightlyResult, NightlyRunRepo, RestoreJobRepo } from './repo.js';
import { applyRetention } from './retention.js';
import { lastSlot, nextRun } from './schedule.js';
import type { BackupService } from './service.js';
import type { BackupSettings } from './settings.js';

/** A project that fails at the slot is tried once more this long after it. */
const RETRY_AFTER_MS = 30 * 60_000;
/** When the schedule can't be read (Basalt's database is unreachable), arming is tried again after this long. */
const ARM_RETRY_MS = 60_000;
/** setTimeout's limit; the nightly timer is never more than a day and an hour away. */
const MAX_TIMER_MS = 2 ** 31 - 1;

export interface Timer { cancel(): void }
export type SetTimer = (fn: () => void, ms: number) => Timer;

const realTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref();
  return { cancel: () => clearTimeout(t) };
};

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const byName = (a: ProjectRow, b: ProjectRow): number => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

export interface BackupSchedulerOptions {
  backups: BackupService; repo: BackupRepo; runs: NightlyRunRepo; projects: ProjectRepo; settings: BackupSettings;
  restores: RestoreJobRepo; clock?: () => Date; setTimer?: (fn: () => void, ms: number) => Timer; logger: HbaLogger;
}

/**
 * Runs the nightly slot in the VPS's local time: every ready project with nightly backups on, one at a time, then
 * Basalt's own data, then the manifest, then retention; a project that failed is tried once more 30 minutes later.
 * While the server's nightly backups are off the slot still comes round, for retention only. Each slot runs once
 * (NightlyRunRepo), however often it is asked to.
 */
export class BackupScheduler {
  private readonly clock: () => Date;
  private readonly setTimer: SetTimer;
  private readonly logger: HbaLogger;
  private state: 'new' | 'started' | 'stopped' = 'new';
  private timer: Timer | null = null;
  /** Bumped by every arm() and by stop(), so an arm() overtaken by another one (or by stop) arms nothing. */
  private armGeneration = 0;
  private readonly retries = new Set<Timer>();
  /** The catch-up, nightly runs and retries under way, for stop() to wait for. */
  private readonly underway = new Set<Promise<void>>();

  constructor(private readonly o: BackupSchedulerOptions) {
    this.clock = o.clock ?? (() => new Date());
    this.setTimer = o.setTimer ?? realTimer;
    this.logger = o.logger;
  }

  /**
   * Arms the next slot, then catches up the most recent one if it never ran (Basalt was down at the time), whatever
   * the storage: this VPS's folder counts like any other. Resolves when the catch-up is over; a failed backup in it is
   * logged, never thrown.
   */
  async start(): Promise<void> {
    this.state = 'started';
    await this.arm();
    if (this.state !== 'started') return;
    await this.track(async () => {
      try {
        const { time } = await this.o.settings.getSchedule();
        await this.runNightly(lastSlot(this.clock(), time));
      } catch (e) {
        this.logger.error(`Catching up the last nightly backup run failed: ${reason(e)}`);
      }
    });
  }

  /** After a schedule change: cancels the timer and arms the next run again. Does nothing unless started. */
  async rearm(): Promise<void> {
    if (this.state !== 'started') return;
    await this.arm();
  }

  /**
   * Cancels the next run and any pending retry, at once. Resolves when a run already under way has finished: its
   * backups are the JobQueue's to finish or stop (at shutdown, stop the queue before waiting for this).
   */
  stop(): Promise<void> {
    this.state = 'stopped';
    this.armGeneration++;
    this.timer?.cancel();
    this.timer = null;
    for (const t of this.retries) t.cancel();
    this.retries.clear();
    return Promise.allSettled([...this.underway]).then(() => {});
  }

  /** The next slot by the saved schedule time (it comes round even while nightly backups are off: retention runs). */
  async nextRunAt(): Promise<Date> {
    return nextRun(this.clock(), (await this.o.settings.getSchedule()).time);
  }

  /**
   * One night's work, recorded in nightly_run; a no-op for a slot that already ran. Each step's failure is logged
   * and recorded, and never stops the steps after it: whatever one project's backup throws, the others, Basalt's own
   * data, the manifest, retention and the record still happen. Rejects only if the schedule, the projects or the
   * slot's row can't be read or written, before anything ran.
   */
  async runNightly(slot: Date): Promise<NightlySummary> {
    const [schedule, ready] = await Promise.all([this.o.settings.getSchedule(), this.o.projects.listReady()]);
    const runId = await this.o.runs.start(slot);
    if (runId === null) return this.summary();
    const startedAt = this.clock();
    const result: NightlyResult = { projectsTotal: 0, projectsOk: 0, metaOk: null, manifestOk: null };
    const failed: ProjectRow[] = [];

    if (schedule.enabled) {
      const due = ready.filter((p) => p.backupsEnabled).sort(byName);
      result.projectsTotal = due.length;
      for (const p of due) {
        try {
          await this.o.backups.backupProject(p, 'scheduled');
          result.projectsOk++;
        } catch (e) {
          failed.push(p);
          this.logger.warn(`Nightly backup of ${p.name} failed (retrying in 30 minutes): ${reason(e)}`);
        }
      }
      result.metaOk = await this.attempt("The nightly backup of Basaltdb's own data", () => this.o.backups.backupMeta());
      result.manifestOk = await this.attempt('Writing the recovery manifest', () => this.o.backups.writeManifest());
    }
    await this.retention();
    try {
      await this.o.runs.finish(runId, result);
    } catch (e) {
      this.logger.error(`Couldn't record the nightly run for ${slot.toISOString()}: ${reason(e)}`);
    }
    if (failed.length > 0) this.armRetry(runId, new Date(Math.max(slot.getTime(), startedAt.getTime()) + RETRY_AFTER_MS), failed, result);
    this.logger.info(schedule.enabled
      ? `Nightly backups for ${slot.toISOString()}: ${result.projectsOk} of ${result.projectsTotal} projects, `
        + `Basaltdb's own data ${result.metaOk ? 'ok' : 'failed'}, manifest ${result.manifestOk ? 'ok' : 'failed'}`
      : `Nightly backups are off; ran retention only for ${slot.toISOString()}`);
    return this.summary();
  }

  /** The latest run, the next one, and who is backed up for the first time tonight. */
  async summary(): Promise<NightlySummary> {
    const [latest, schedule, storage, ready] = await Promise.all([
      this.o.runs.latest(), this.o.settings.getSchedule(), this.o.settings.getStorage(), this.o.projects.listReady(),
    ]);
    const now = this.clock();
    const since = lastSlot(now, schedule.time).getTime();
    return {
      slot: latest ? latest.slot.toISOString() : null,
      projectsTotal: latest?.projectsTotal ?? 0,
      projectsOk: latest?.projectsOk ?? 0,
      metaOk: latest?.metaOk ?? null,
      manifestOk: latest?.manifestOk ?? null,
      // The run records when it finished, which is when its manifest was last written.
      manifestAt: latest?.manifestOk && latest.finishedAt ? latest.finishedAt.toISOString() : null,
      nextRunAt: schedule.enabled ? nextRun(now, schedule.time).toISOString() : null,
      firstBackupTonight: schedule.enabled
        ? ready.filter((p) => p.backupsEnabled && p.createdAt.getTime() > since).sort(byName).map((p) => p.name)
        : [],
      storage: storage.mode === 'local' ? 'vps' : 'cloud',
      nightlyEnabled: schedule.enabled,
    };
  }

  private after(ms: number, fn: () => void): Timer {
    return this.setTimer(fn, Math.min(Math.max(0, ms), MAX_TIMER_MS));
  }

  /** Never rejects: if the schedule can't be read, it logs and tries again in a minute. */
  private async arm(): Promise<void> {
    const generation = ++this.armGeneration;
    let next: Date | null = null;
    let error: unknown = null;
    try {
      next = await this.nextRunAt();
    } catch (e) {
      error = e;
    }
    if (generation !== this.armGeneration || this.state !== 'started') return;
    this.timer?.cancel();
    if (next === null) {
      this.logger.error(`Couldn't arm the nightly backups; trying again in a minute: ${reason(error)}`);
      this.timer = this.after(ARM_RETRY_MS, () => void this.rearm());
      return;
    }
    const slot = next;
    this.timer = this.after(slot.getTime() - this.clock().getTime(), () => this.track(() => this.fire(slot)));
  }

  /** Runs `work` (which never rejects) as a run under way, until it settles. */
  private track(work: () => Promise<void>): Promise<void> {
    const p = work().finally(() => this.underway.delete(p));
    this.underway.add(p);
    return p;
  }

  /** The armed slot is due. Never rejects. */
  private async fire(slot: Date): Promise<void> {
    if (this.state !== 'started') return;
    // The timer runs on elapsed time; if the wall clock was set back since, the slot isn't due yet.
    if (this.clock().getTime() < slot.getTime()) return this.arm();
    try {
      await this.runNightly(slot);
    } catch (e) {
      this.logger.error(`The nightly backup run for ${slot.toISOString()} failed: ${reason(e)}`);
    }
    await this.arm();
  }

  private armRetry(runId: number, at: Date, failed: ProjectRow[], result: NightlyResult): void {
    if (this.state === 'stopped') return;
    const timer = this.after(at.getTime() - this.clock().getTime(), () => this.track(async () => {
      this.retries.delete(timer);
      await this.retry(runId, failed, result);
    }));
    this.retries.add(timer);
  }

  /**
   * Each project that failed at the slot, once more (attempt 2), unless it is gone or its nightly backups (or the
   * server's) are off by now. When any succeeds, the manifest is written again so it lists them, and the run's
   * record is updated. Never rejects.
   */
  private async retry(runId: number, failed: ProjectRow[], result: NightlyResult): Promise<void> {
    try {
      if (!(await this.o.settings.getSchedule()).enabled) return;
      let ok = 0;
      for (const before of failed) {
        const p = await this.o.projects.getReady(before.name);
        if (!p || p.id !== before.id || !p.backupsEnabled) continue;
        try {
          await this.o.backups.backupProject(p, 'scheduled', { attempt: 2 });
          ok++;
        } catch (e) {
          this.logger.warn(`The retry of ${p.name}'s nightly backup failed too: ${reason(e)}`);
        }
      }
      if (ok === 0) return;
      const rewritten = await this.attempt('Writing the recovery manifest after the retry', () => this.o.backups.writeManifest());
      await this.o.runs.finish(runId, { ...result, projectsOk: result.projectsOk + ok, manifestOk: rewritten || result.manifestOk });
    } catch (e) {
      this.logger.error(`The retry of failed nightly backups failed: ${reason(e)}`);
    }
  }

  private async attempt(what: string, fn: () => Promise<unknown>): Promise<boolean> {
    try {
      await fn();
      return true;
    } catch (e) {
      this.logger.warn(`${what} failed: ${reason(e)}`);
      return false;
    }
  }

  private async retention(): Promise<void> {
    try {
      await applyRetention({
        repo: this.o.repo, storeAt: (location) => this.o.backups.storeAt(location), projects: this.o.projects,
        settings: this.o.settings, restores: this.o.restores, clock: this.clock, logger: this.logger,
      });
    } catch (e) {
      this.logger.error(`Retention failed; expired backups are kept until the next run: ${reason(e)}`);
    }
  }
}
