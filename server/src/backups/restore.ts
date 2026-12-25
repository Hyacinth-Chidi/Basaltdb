import { Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import type pg from 'pg';
import { z } from 'zod';
import type { RestoreJobView, RestoreRequest } from '@basalt/shared';
import { audit } from '../audit/audit.js';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import type { HbaLogger } from '../hba/manager.js';
import type { VpsSource } from '../http/app.js';
import { passwordRefusedMessage, type LoginSubject } from '../projects/login-errors.js';
import { adoptedDb as realAdoptedDb, type AdoptedDb, type SwapNames, type SwapOids } from '../projects/adopted-db.js';
import { restoreProjectName, validateProjectName } from '../projects/names.js';
import { pgAdmin as realPgAdmin, type PgAdmin } from '../projects/pg-admin.js';
import type { ProjectRepo, ProjectRow } from '../projects/repo.js';
import type { ProjectService } from '../projects/service.js';
import type { AdminPools } from '../servers/admin-pools.js';
import { serverLabel, type ServerRef } from '../servers/ref.js';
import type { ServerRegistry } from '../servers/registry.js';
import type { SettingsRepo } from '../settings/settings-repo.js';
import { formatBytes, LocalStore } from './local-store.js';
import { ADOPTED_RESTORE_ARGS, restoreArgs, ToolError, type PgTools, type ToolRun, type ToolTarget } from './pg-tools.js';
import { QueueStopped, type JobQueue } from './queue.js';
import type { BackupRepo, BackupRow, RestoreJobRepo, RestoreJobRow, RestoreMode } from './repo.js';
import { BackupBusy, type BackupService } from './service.js';
import { hashingCounter, StorageError, type BackupStore, type PutResult } from './store.js';

const MiB = 1024 * 1024;
/** A replace needs room on the VPS for a second copy of the database while it loads, with a margin. */
/** A restore needs room for the database it loads (× 1.2), 256 MiB more, and the 15% of the disk always kept free. */
const RESTORE_ROOM_FACTOR = 1.2;
const RESTORE_ROOM_EXTRA = 256 * MiB;
const DISK_FLOOR = 0.15;
const DISK_CHECK_MS = 2000;
/** How Postgres refuses a wrong password, and a login its pg_hba rules don't admit. */
const PASSWORD_REFUSED = /password authentication failed for user/;
const HBA_REFUSED = /pg_hba\.conf rejects connection|no pg_hba\.conf entry/;
/**
 * A restore that left a project paused, or its database renamed away (Postgres went away mid-way, say), is repaired
 * while Basalt runs, not only at the next start: tried again after this long, then twice as long each time, up to
 * REPAIR_MAX_MS (final review I3).
 */
const REPAIR_FIRST_MS = 30_000;
const REPAIR_MAX_MS = 5 * 60_000;
const CHECKSUM_MISMATCH = "The backup doesn't match its checksum: it changed after it was taken, so it wasn't restored.";
/**
 * The pause's second pass comes this long after the first: a session that passed the connection-limit check just
 * before the limit went to 0 shows up in pg_stat_activity only a moment later.
 */
const PAUSE_SETTLE_MS = 1000;
/** Recording a finished job, and lifting a pause, are tried this often, a little longer apart each time. */
const RETRY_ATTEMPTS = 3;
const RETRY_BACKOFF_MS = 500;

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const tempDbName = (jobId: number): string => `basalt_restore_${jobId}`;
const oldDbName = (jobId: number): string => `basalt_old_${jobId}`;
const swapNames = (jobId: number, live: string): SwapNames => ({
  live, temp: tempDbName(jobId), old: oldDbName(jobId), hold: `basalt_hold_${jobId}`, found: `basalt_found_${jobId}`,
});
/** Follows the error of a restore that found somebody else's database under the live name (putBackAdopted). */
const foundNote = (n: SwapNames): string =>
  ` While it was paused, another database named ${n.live} was made on that server, probably by the app itself. It is kept as ${n.found}: look at it, then drop it by hand.`;
/** Where a cloud backup is downloaded to in the backup folder (`.restore-<job>.partial` while it is written). */
const stagingKey = (jobId: number): string => `.restore-${jobId}`;

const requestSchema = z.object({
  mode: z.enum(['new', 'replace']),
  targetMajor: z.number().int().positive().optional(),
  confirmName: z.string().optional(),
});

const toView = (j: RestoreJobRow): RestoreJobView => ({
  id: j.id, mode: j.mode, status: j.status, step: j.step, targetName: j.targetName, error: j.error,
  startedAt: j.startedAt.toISOString(), finishedAt: j.finishedAt?.toISOString() ?? null, preBackupId: j.preBackupId,
});

/** A step failed; the message is the job's error, for the owner. */
class RestoreFailed extends Error {}

/**
 * Staging a backup's copy failed. `lasting`: trying again won't help (the object is missing, or isn't the backup it
 * should be); otherwise the storage or the disk may well work on another try.
 */
export class StageFailed extends RestoreFailed {
  constructor(message: string, readonly lasting: boolean) {
    super(message);
  }
}

/** Something only startup recovery can finish (put the live database back, lift a pause): the job stays running. */
class LeftForRecovery extends Error {}

/** The job's error: the owner reads it on the restore's progress. */
function jobError(e: unknown): string {
  if (e instanceof RestoreFailed || e instanceof AppError || e instanceof ToolError) return e.message;
  return `The restore failed: ${reason(e)}`;
}

/** Hashes a stream to its end. */
async function digest(stream: Readable): Promise<PutResult> {
  const counter = hashingCounter();
  await pipeline(stream, counter, new Writable({ write: (_chunk, _enc, cb) => cb() }));
  return counter.result();
}

/**
 * Downloads `from` into the backup folder as `staging` (`<staging>.partial`, mode 0600, while it is written), hashing
 * as it goes, and checks the hash against `expected.sha256` before anything reads the copy; the folder's 15% floor is
 * checked first. Removing the copy (`local.delete(staging)`) is the caller's, whatever happens.
 */
export async function stageVerified(
  local: LocalStore, from: { store: BackupStore; key: string }, staging: string, expected: { sha256: string; sizeBytes: number | null },
): Promise<PutResult> {
  let verified: PutResult;
  try {
    await local.ensureRoom(expected.sizeBytes ?? 0);
    verified = await local.put(staging, await from.store.get(from.key));
  } catch (e) {
    if (e instanceof StorageError && e.kind === 'disk_full') throw new StageFailed(e.message, false);
    throw new StageFailed(`Couldn't read the backup: ${reason(e)}`, e instanceof StorageError && e.kind === 'not_found');
  }
  if (verified.sha256 !== expected.sha256) throw new StageFailed(CHECKSUM_MISMATCH, true);
  return verified;
}

/**
 * Asked every `every` ms while pg_restore runs, and once more when it has finished: a message stops the load, which
 * then fails with it. pg_restore runs as one transaction, so a stopped load leaves nothing behind.
 */
export interface LoadWatch { every: number; stopIf: () => string | null }

/** Feeds an already verified copy to pg_restore with `args`; resolves with the hash of the bytes pg_restore read. */
export async function loadArchive(
  tools: PgTools, from: { store: BackupStore; key: string }, target: ToolTarget, args: string[], watch?: LoadWatch,
): Promise<PutResult> {
  let input: Readable;
  try {
    input = await from.store.get(from.key);
  } catch (e) {
    throw new RestoreFailed(`Couldn't read the backup: ${reason(e)}`);
  }
  let run: ToolRun;
  try {
    run = tools.run('pg_restore', target, args);
  } catch (e) {
    input.destroy();
    throw new RestoreFailed(`pg_restore couldn't start: ${reason(e)}`);
  }
  run.stdout.resume();
  const counter = hashingCounter();
  let stopped: string | null = null;
  const timer = watch
    ? setInterval(() => {
      if (stopped !== null) return;
      stopped = watch.stopIf();
      if (stopped !== null) run.kill();
    }, watch.every)
    : null;
  try {
    // A pg_restore that fails stops reading, which breaks the pipe: its own error is the one that matters. A read that
    // fails ends pg_restore's input, so pg_restore fails as well (one transaction: nothing is left half-loaded).
    const [restored, fed] = await Promise.allSettled([run.done, pipeline(input, counter, run.stdin)]);
    stopped ??= watch?.stopIf() ?? null;
    if (stopped !== null) throw new RestoreFailed(stopped);
    if (restored.status === 'rejected') throw restored.reason;
    if (fed.status === 'rejected') throw new RestoreFailed(`Couldn't read the backup: ${reason(fed.reason)}`);
    return counter.result();
  } finally {
    if (timer) clearInterval(timer);
  }
}

/** The bytes pg_restore read are the ones checked before it ran, and those are the backup's (`sha256`). */
export function checkLoaded(sha256: string, verified: PutResult, loaded: PutResult): void {
  if (verified.sha256 !== sha256 || loaded.sha256 !== sha256 || loaded.sizeBytes !== verified.sizeBytes) {
    throw new RestoreFailed(CHECKSUM_MISMATCH);
  }
}

/** After a failed or interrupted swap: the live database under its own name, taking connections again. */
async function putBack(admin: PgAdmin, pool: pg.Pool, live: string, old: string): Promise<void> {
  if (!(await admin.databaseExists(pool, live))) {
    if (!(await admin.databaseExists(pool, old))) throw new Error(`neither ${live} nor ${old} exists`);
    await admin.renameDatabase(pool, old, live);
  }
  await admin.allowConnections(pool, live);
}

/**
 * Whether both renames of a swap went through: the restored database has the live name, the replaced one is
 * basalt_old_<job>, and nothing is left under basalt_restore_<job>. A basalt_old_<job> beside a basalt_restore_<job>
 * is something else (the swap never got that far), never a landed swap.
 */
async function swapLanded(admin: PgAdmin, pool: pg.Pool, p: { live: string; old: string; temp: string }): Promise<boolean> {
  return (await admin.databaseExists(pool, p.live)) && (await admin.databaseExists(pool, p.old))
    && !(await admin.databaseExists(pool, p.temp));
}

type SucceededBackup = BackupRow & { sha256: string; projectName: string };

/** What a validated request will do. */
interface Plan {
  mode: RestoreMode;
  backup: SucceededBackup;
  store: BackupStore;
  /** The JobQueue key: the project replaced, or for a restore into new the backup's project while it exists. */
  key: string | null;
  targetName: string;
  /** Replace: the project whose database is replaced. */
  project: ProjectRow | null;
  /** New: the Postgres version the new project goes on. */
  targetMajor: number;
}

export interface RestoreServiceOptions {
  backups: BackupService; repo: BackupRepo; jobs: RestoreJobRepo; projects: ProjectService; projectRepo: ProjectRepo;
  tools: PgTools; queue: JobQueue; pools: AdminPools; registry: ServerRegistry; settings: SettingsRepo; vps: VpsSource;
  meta: pg.Pool; config: Config; logger: HbaLogger; clock?: () => Date;
  /** The backup folder, where a cloud backup is downloaded and verified before pg_restore reads it. Default: config.localBackupDir. */
  local?: LocalStore;
  /** Overridable so tests can replace a single admin function. */
  pgAdmin?: PgAdmin;
  adoptedDb?: AdoptedDb;
  /** How often the disk is checked while pg_restore loads. Default: DISK_CHECK_MS. */
  diskCheckMs?: number;
  /** The first wait before repairing a restore left for recovery; it doubles up to REPAIR_MAX_MS. Default: REPAIR_FIRST_MS. */
  repairEveryMs?: number;
}

/**
 * Restores a backup into a new project, or over a project's database, never in place: a replace loads into
 * basalt_restore_<job> while the app keeps running, then pauses the app, takes the "Before restore" backup and swaps
 * the loaded database in by renaming. Each restore runs through the JobQueue under the project's key.
 *
 * pg_restore logs in as the project role (never as the superuser with `--role`, which a function in the archive could
 * undo with `RESET ROLE`), and an archive's bytes are checked against the backup row's sha256 before pg_restore sees
 * any of them: a backup in the folder is hashed in a read of its own, and a cloud backup is downloaded into the folder
 * while hashing, and pg_restore reads that verified copy.
 *
 * Over an adopted project it goes differently (replaceAdopted): the owner's own superuser restores, since only that can
 * put other roles' owners and grants back, and the app is paused by moving its database out of the way.
 */
export class RestoreService {
  private readonly local: LocalStore;
  private readonly logger: HbaLogger;
  private readonly admin: PgAdmin;
  private readonly adopted: AdoptedDb;
  /** Projects (queue keys) with a restore waiting to be repaired (scheduleRepair). */
  private readonly repairing = new Set<string>();
  private readonly repairTimers = new Set<NodeJS.Timeout>();
  private repairsStopped = false;

  constructor(private readonly o: RestoreServiceOptions) {
    this.local = o.local ?? new LocalStore(o.config.localBackupDir);
    this.logger = o.logger;
    this.admin = o.pgAdmin ?? realPgAdmin;
    this.adopted = o.adoptedDb ?? realAdoptedDb;
  }

  /**
   * Validates, records the job (audited `restore.started`) and queues it; resolves with the running job. Refusals
   * (404, 400, 409 `not_restorable`, `busy`, `version_unavailable`, `not_enough_disk`, `name_taken`) write nothing.
   */
  async start(backupId: number, req: RestoreRequest, ctx: { ip: string }): Promise<RestoreJobView> {
    const plan = await this.plan(backupId, requestSchema.parse(req));
    // The busy check and queue.run (which marks the project busy) in one synchronous stretch, so two requests can't
    // both pass it; accept() yields at its first await before writing anything.
    if (plan.key !== null && this.o.queue.busy(plan.key)) throw new BackupBusy(plan.key);
    const accepted = this.accept(plan, ctx);
    accepted.catch(() => {}); // the caller gets it below
    let ran = false;
    this.o.queue.run(plan.key, async () => {
      ran = true;
      const job = await accepted.catch(() => null);
      if (job) await this.execute(job, plan, ctx);
    }).catch(async (e: unknown) => {
      if (ran) return this.logger.error(`The restore of ${plan.targetName} stopped unexpectedly: ${reason(e)}`);
      // The queue failed before the job could start (no session for the job lock): the row mustn't stay running.
      const job = await accepted.catch(() => null);
      if (job) await this.failed(job, plan, ctx, `Couldn't start the restore: ${reason(e)}`);
    });
    return toView(await accepted);
  }

  async get(id: number): Promise<RestoreJobView> {
    const job = await this.o.jobs.get(id);
    if (!job) throw new AppError(404, 'not_found', 'No such restore.');
    return toView(job);
  }

  /**
   * At startup, before any job runs, for each running job. A replace: one whose swap had landed (or was recorded
   * `done`) is finished as succeeded and its basalt_old_<job> dropped; otherwise a live database the swap had renamed
   * away gets its name back and takes connections again, and a leftover basalt_restore_<job> is dropped. Either way
   * the project's pause is lifted. A restore into new: a project that had loaded (`checking`) is kept and the job
   * finished as succeeded; otherwise the project it was loading is dropped. A downloaded copy is removed. The rest
   * fail with "Interrupted by a restart". A job whose cleanup fails stays running, for the next start; over an adopted
   * project it is also tried again meanwhile, since after a reboot its server may simply come up after Basalt.
   */
  async recoverInterrupted(): Promise<void> {
    for (const job of await this.o.jobs.listRunning()) {
      try {
        await this.settleLeftover(job, 'Interrupted by a restart', 'before a restart');
      } catch (e) {
        this.logger.error(`Could not clean up interrupted restore ${job.id} of ${job.targetName}; it stays running until the next start: ${reason(e)}`);
        const project = job.targetProjectId === null ? null : await this.o.projectRepo.get(job.targetProjectId).catch(() => null);
        if (job.mode === 'replace' && project?.source === 'adopted') this.scheduleRepair(job.id, project.name, this.o.repairEveryMs ?? REPAIR_FIRST_MS);
      }
    }
  }

  private refuseWhileRepairing(key: string): void {
    if (this.repairing.has(key)) {
      throw new AppError(409, 'busy', `${key} is being put right after a restore that stopped partway. Try again in a few minutes.`);
    }
  }

  /** For shutdown: no repair (scheduleRepair) starts from now on. */
  stopRepairs(): void {
    this.repairsStopped = true;
    for (const t of this.repairTimers) clearTimeout(t);
    this.repairTimers.clear();
  }

  /**
   * Finishes a running job whose own run couldn't: as succeeded if the restore had gone through, else as failed with
   * `failMessage`, once the live database is back and the pause lifted. Throws when that cleanup fails.
   */
  private async settleLeftover(job: RestoreJobRow, failMessage: string, when: string): Promise<void> {
    const detail = { mode: job.mode, backupId: job.backupId, target: job.targetName };
    const { succeeded, note } = job.mode === 'replace' ? await this.recoverReplace(job) : { succeeded: await this.recoverNew(job), note: '' };
    await this.local.delete(stagingKey(job.id));
    if (succeeded) {
      await this.finish(job.id);
      await audit(this.o.meta, { action: 'restore.succeeded', target: job.targetName, detail });
      this.logger.info(`Restore ${job.id} of ${job.targetName} had gone through ${when}; it is now marked succeeded`);
    } else {
      await this.o.jobs.fail(job.id, note === '' ? failMessage : `${failMessage}.${note}`);
      await audit(this.o.meta, { action: 'restore.failed', target: job.targetName, detail });
      this.logger.warn(`Restore ${job.id} of ${job.targetName} didn't go through (${failMessage}) and is now marked failed.${note}`);
    }
  }

  /**
   * After LeftForRecovery: the job is repaired as startup recovery would (settleLeftover), in its project's queue turn,
   * after `delayMs` and again, ever less often, until that works. Meanwhile no restore starts on the project.
   */
  private scheduleRepair(jobId: number, key: string, delayMs: number): void {
    if (this.repairsStopped) return;
    this.repairing.add(key);
    const timer = setTimeout(() => {
      this.repairTimers.delete(timer);
      const again = (): void => this.scheduleRepair(jobId, key, Math.min(delayMs * 2, REPAIR_MAX_MS));
      this.o.queue.run(key, async () => {
        const job = await this.o.jobs.get(jobId);
        if (job && job.status === 'running') {
          await this.settleLeftover(job, 'The restore stopped partway; the project was put back as it was', 'after all');
        }
      }).then(() => {
        this.repairing.delete(key);
      }, (e: unknown) => {
        if (e instanceof QueueStopped) return;
        this.logger.error(`Restore ${jobId} of ${key} still needs repairing; trying again in ${Math.round(Math.min(delayMs * 2, REPAIR_MAX_MS) / 1000)} s: ${reason(e)}`);
        again();
      });
    }, delayMs);
    timer.unref();
    this.repairTimers.add(timer);
  }

  private async plan(backupId: number, req: z.infer<typeof requestSchema>): Promise<Plan> {
    const row = await this.o.repo.get(backupId);
    if (!row) throw new AppError(404, 'not_found', 'No such backup.');
    const refuse = (message: string) => new AppError(409, 'not_restorable', message);
    if (row.kind === 'meta') throw refuse("This is a backup of Basaltdb's own data, which only `basalt restore-from-storage` restores.");
    if (row.status === 'running') throw refuse('This backup is still running.');
    if (row.status === 'failed') throw refuse("This backup failed, so there's nothing to restore.");
    if (row.sha256 === null || row.projectName === null) throw refuse('This backup has no checksum to check it against.');
    const backup = row as SucceededBackup;
    const store = await this.o.backups.storeAt(backup.location);
    if (!store) throw refuse("This backup is in previous storage, which Basaltdb can't reach any more.");
    return req.mode === 'replace' ? this.planReplace(backup, store, req.confirmName) : this.planNew(backup, store, req.targetMajor);
  }

  private async planReplace(backup: SucceededBackup, store: BackupStore, confirmName: string | undefined): Promise<Plan> {
    const project = backup.projectId === null ? null : await this.o.projectRepo.get(backup.projectId);
    if (!project) {
      throw new AppError(409, 'not_restorable', `${backup.projectName} was deleted, so this backup can only be restored as a new project.`);
    }
    if (confirmName !== project.name) throw new AppError(400, 'confirm_mismatch', 'Type the project name to confirm.');
    // Being deleted (or still being created): its database is about to change under the restore.
    if (project.status !== 'ready') throw new AppError(409, 'busy', `${project.name} is being changed right now. Try again when that has finished.`);
    if (this.o.queue.busy(project.name)) throw new BackupBusy(project.name);
    this.refuseWhileRepairing(project.name);
    const pool = await this.online(project.server, serverLabel(project));
    await this.o.pools.verify(project.server);
    // The live database may have shrunk since the backup (a mass DELETE, say): the load needs room for what it holds.
    const live = await this.admin.databaseSize(pool, project.dbName);
    this.ensureRestoreRoom(Math.max(live, backup.dbSizeBytes ?? 0), `over ${project.name}`);
    await this.ensureDownloadRoom(backup);
    return { mode: 'replace', backup, store, key: project.name, targetName: project.name, project, targetMajor: project.majorVersion };
  }

  private async planNew(backup: SucceededBackup, store: BackupStore, requested: number | undefined): Promise<Plan> {
    // The backup's project, while it exists, is busy for as long as this restore is queued or running.
    const key = backup.projectId === null ? null : backup.projectName;
    if (key !== null && this.o.queue.busy(key)) throw new BackupBusy(key);
    if (key !== null) this.refuseWhileRepairing(key);
    const targetMajor = await this.targetMajor(backup.majorVersion, requested);
    const targetName = restoreProjectName(backup.projectName, backup.startedAt);
    const checked = validateProjectName(targetName);
    if (!checked.ok) throw new AppError(400, 'name_invalid', checked.message);
    if (await this.o.projectRepo.getReady(targetName)) throw new AppError(409, 'name_taken', `A project named “${targetName}” already exists.`);
    if (await this.admin.dbOrRoleExists(this.o.pools.get(targetMajor), checked.dbName, checked.dbName)) {
      throw new AppError(409, 'name_taken', `A database or user named ${checked.dbName} already exists on Postgres ${targetMajor}.`);
    }
    // A backup taken before sizes were recorded: its archive's size is a lower bound, and the watch during the load
    // stops it at the floor.
    this.ensureRestoreRoom(backup.dbSizeBytes ?? backup.sizeBytes ?? 0, `${backup.projectName} as a new project`);
    await this.ensureDownloadRoom(backup);
    return { mode: 'new', backup, store, key, targetName, project: null, targetMajor };
  }

  /** The version asked for (never older than the backup's), else the backup's if running, else the next running one up. */
  private async targetMajor(from: number, requested: number | undefined): Promise<number> {
    if (requested !== undefined) {
      if (requested < from) {
        throw new AppError(400, 'invalid_input', `This backup is from Postgres ${from}, so it can only be restored onto Postgres ${from} or newer.`);
      }
      await this.online(requested, `Postgres ${requested}`);
      return requested;
    }
    const enabled = (await this.o.registry.listManaged()).filter((s) => s.status !== 'disabled' && s.majorVersion >= from);
    for (const s of enabled) {
      if (await this.online(s.majorVersion, s.name).then(() => true, () => false)) return s.majorVersion;
    }
    throw new AppError(409, 'version_unavailable', `No Postgres ${from} or newer is running right now.`);
  }

  /** The server's admin pool, when Basalt uses the server and it answers. */
  private async online(ref: ServerRef, label: string): Promise<pg.Pool> {
    const unavailable = new AppError(409, 'version_unavailable', `${label} isn’t running right now.`);
    if (!(await this.o.registry.inUse(ref))) throw unavailable;
    try {
      const pool = this.o.pools.get(ref);
      await pool.query('select 1');
      return pool;
    } catch {
      throw unavailable;
    }
  }

  /** A cloud backup is downloaded into the backup folder first; that must leave the folder's 15% floor free. */
  private async ensureDownloadRoom(backup: SucceededBackup): Promise<void> {
    if (backup.location === 'local') return;
    try {
      await this.local.ensureRoom(backup.sizeBytes ?? 0);
    } catch (e) {
      if (e instanceof StorageError && e.kind === 'disk_full') throw new AppError(409, 'not_enough_disk', e.message);
      throw e;
    }
  }

  /** Writes the running job row and audits `restore.started`. */
  private async accept(plan: Plan, ctx: { ip: string }): Promise<RestoreJobRow> {
    const job = await this.o.jobs.insert({
      backupId: plan.backup.id, mode: plan.mode, sourceProjectId: plan.backup.projectId,
      targetProjectId: plan.project?.id ?? null, targetName: plan.targetName,
    });
    try {
      await audit(this.o.meta, { action: 'restore.started', target: plan.targetName, ip: ctx.ip, detail: this.detail(plan) });
    } catch (e) {
      await this.o.jobs.fail(job.id, `Couldn't start the restore: ${reason(e)}`).catch(() => {});
      throw e;
    }
    return job;
  }

  private detail(plan: Plan): Record<string, unknown> {
    return { mode: plan.mode, backupId: plan.backup.id, target: plan.targetName };
  }

  /** Runs the job in its queue turn. Never throws: every outcome ends up in the row (or, rarely, in the log). */
  private async execute(job: RestoreJobRow, plan: Plan, ctx: { ip: string }): Promise<void> {
    try {
      if (plan.mode === 'replace') await this.replace(job, plan);
      else await this.intoNew(job, plan);
    } catch (e) {
      if (e instanceof LeftForRecovery) {
        this.logger.error(e.message);
        if (plan.key !== null) this.scheduleRepair(job.id, plan.key, this.o.repairEveryMs ?? REPAIR_FIRST_MS);
        return;
      }
      return this.failed(job, plan, ctx, jobError(e));
    }
    try {
      await this.finish(job.id);
      await audit(this.o.meta, { action: 'restore.succeeded', target: plan.targetName, ip: ctx.ip, detail: this.detail(plan) });
    } catch (e) {
      this.logger.error(`Restore ${job.id} of ${plan.targetName} finished, but that couldn't be recorded: ${reason(e)}`);
    }
  }

  /** jobs.finish, tried RETRY_ATTEMPTS times: a restore that worked must not be left to look interrupted. */
  private async finish(jobId: number): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.o.jobs.finish(jobId);
        return;
      } catch (e) {
        if (attempt >= RETRY_ATTEMPTS) throw e;
        await sleep(RETRY_BACKOFF_MS * attempt);
      }
    }
  }

  private async failed(job: RestoreJobRow, plan: Plan, ctx: { ip: string }, error: string): Promise<void> {
    this.logger.warn(`Restore ${job.id} of ${plan.targetName} failed: ${error}`);
    try {
      await this.o.jobs.fail(job.id, error);
      await audit(this.o.meta, { action: 'restore.failed', target: plan.targetName, ip: ctx.ip, detail: this.detail(plan) });
    } catch (e) {
      this.logger.error(`Restore ${job.id} of ${plan.targetName} failed, but that couldn't be recorded: ${reason(e)}`);
    }
  }

  /**
   * creating (basalt_restore_<job>) → loading → checking, while the app keeps running → pre-backup: the project's
   * role is paused (no logins, its sessions ended) and the "Before restore" backup is taken of the database as the
   * swap will find it → swapping → done, the replaced copy dropped (nothing has written to it since that backup).
   * Before the swap, a failure drops the temporary database and leaves the live one untouched; a failed swap puts
   * the live database back, unless its last rename had landed, in which case the restore stands. The pause is lifted
   * on every way out; if even that fails, the job is left for startup recovery.
   */
  private async replace(job: RestoreJobRow, plan: Plan): Promise<void> {
    // It may have changed while the job waited its turn.
    const project = await this.o.projectRepo.get(plan.project!.id);
    if (!project) throw new RestoreFailed(`${plan.targetName} was deleted before the restore could start.`);
    if (project.status !== 'ready') throw new RestoreFailed(`${plan.targetName} was being changed when the restore's turn came, so nothing was restored.`);
    if (project.source === 'adopted') return this.replaceAdopted(job, plan, project);
    const password = await this.o.projectRepo.getPassword(project.id);
    if (password === null) throw new RestoreFailed(`${project.name} has no stored password to load the backup as its user, so nothing was restored.`);

    const tempDb = tempDbName(job.id);
    const oldDb = oldDbName(job.id);
    const pool = this.o.pools.get(project.server);
    await this.o.jobs.setStep(job.id, 'creating', { tempDb });
    let paused = false;
    let swapping = false;
    try {
      await this.admin.createDatabaseFor(pool, { db: tempDb, owner: project.roleName });
      await this.o.jobs.setStep(job.id, 'loading');
      const source = await this.verified(job, plan);
      const loaded = await this.pgRestore(source.from, {
        major: project.majorVersion, database: tempDb, login: { user: project.roleName, password },
      }, project);
      await this.o.jobs.setStep(job.id, 'checking');
      this.check(plan.backup, source.verified, loaded);

      await this.o.jobs.setStep(job.id, 'pre-backup');
      paused = true;
      try {
        await this.pause(pool, project);
      } catch (e) {
        throw new RestoreFailed(`Couldn't pause ${project.name} for the backup before the restore, so nothing was changed: ${reason(e)}`);
      }
      let pre: BackupRow;
      try {
        pre = await this.o.backups.backupProject(project, 'pre-restore', { inQueue: true });
      } catch (e) {
        throw new RestoreFailed(`The backup before the restore failed, so nothing was changed: ${reason(e)}`);
      }
      await this.o.jobs.setStep(job.id, 'swapping', { oldDb, preBackupId: pre.id });
      swapping = true;
      await this.admin.swapDatabase(pool, { live: project.dbName, incoming: tempDb, old: oldDb });
    } catch (e) {
      // A swap whose last rename landed all the same has restored the project: carry on as after a swap without error.
      if (!swapping || !(await this.landedAfterError(job, project, pool, e))) {
        await this.admin.dropTempDatabase(pool, tempDb).catch((de: unknown) => {
          this.logger.warn(`Restore ${job.id}: couldn't drop ${tempDb} on Postgres ${project.majorVersion}; drop it by hand: ${reason(de)}`);
        });
        if (paused) await this.lift(job, pool, project, e);
        throw swapping ? new RestoreFailed(`Couldn't swap in the restored database, so ${project.name} was left as it was: ${reason(e)}`) : e;
      }
    } finally {
      await this.unstage(job.id);
    }
    // The restored database is live: the restore has succeeded, whatever happens to the old copy. Recorded first, so
    // startup recovery can tell even once basalt_old_<job> is gone.
    await this.o.jobs.setStep(job.id, 'done').catch((e: unknown) => {
      this.logger.warn(`Restore ${job.id}: couldn't record that ${project.dbName} is restored: ${reason(e)}`);
    });
    await this.admin.dropTempDatabase(pool, oldDb).catch((e: unknown) => {
      this.logger.warn(`Restore ${job.id}: ${project.dbName} is restored, but the old copy ${oldDb} on Postgres `
        + `${project.majorVersion} couldn't be dropped; drop it by hand: ${reason(e)}`);
    });
    await this.lift(job, pool, project);
  }

  /**
   * replace, over an adopted project. creating: basalt_restore_<job>, like the live database → loading, as the server's
   * superuser → checking, then the live database's grants and settings go on it, all while the app keeps running →
   * pre-backup: the live database becomes basalt_old_<job>, which is what pauses the app, with an empty one holding its
   * name (SwapNames.hold), and the "Before restore" backup is taken of it there → swapping: the loaded one takes the
   * live name → done, the old one dropped. After any failure the live database is back under its name; if that fails,
   * the job is left for recovery.
   */
  private async replaceAdopted(job: RestoreJobRow, plan: Plan, project: ProjectRow): Promise<void> {
    const names = swapNames(job.id, project.dbName);
    const label = serverLabel(project);
    const pool = this.o.pools.get(project.server);
    await this.sameServer(project);
    await this.o.jobs.setStep(job.id, 'creating', { tempDb: names.temp });
    /** Set once the live database may have moved. */
    let oids: SwapOids | null = null;
    let swapping = false;
    try {
      await this.adopted.createLike(pool, { temp: names.temp, like: names.live });
      await this.o.jobs.setStep(job.id, 'loading');
      const source = await this.verified(job, plan);
      const loaded = await loadArchive(
        this.o.tools, source.from, this.o.pools.toolTarget(project.server, project.majorVersion, names.temp), [...ADOPTED_RESTORE_ARGS],
        { every: this.o.diskCheckMs ?? DISK_CHECK_MS, stopIf: () => this.diskLow() },
      );
      await this.o.jobs.setStep(job.id, 'checking');
      this.check(plan.backup, source.verified, loaded);
      try {
        await this.adopted.dressLike(pool, { temp: names.temp, like: names.live });
      } catch (e) {
        throw new RestoreFailed(`Couldn't copy ${names.live}'s grants and settings to the restored database, so nothing was changed: ${reason(e)}`);
      }

      await this.sameServer(project);
      const ids = await this.adopted.prepareSwap(pool, names);
      // Recorded first: recovery then knows the live database may be away, and which one it is.
      await this.o.jobs.setStep(job.id, 'pre-backup', { oldDb: names.old, oids: ids });
      oids = ids;
      try {
        await this.adopted.moveAway(pool, names, ids);
      } catch (e) {
        throw new RestoreFailed(`Couldn't pause ${project.name} for the backup before the restore, so nothing was changed: ${reason(e)}`);
      }
      let pre: BackupRow;
      try {
        pre = await this.o.backups.backupProject(project, 'pre-restore', { inQueue: true, database: names.old });
      } catch (e) {
        throw new RestoreFailed(`The backup before the restore failed, so nothing was changed: ${reason(e)}`);
      }
      await this.o.jobs.setStep(job.id, 'swapping', { preBackupId: pre.id });
      swapping = true;
      await this.adopted.moveIn(pool, names, ids);
    } catch (e) {
      const after = oids === null ? { landed: false, found: false } : await this.adoptedAfterError(job, project, pool, names, oids, e);
      if (!after.landed) {
        await this.dropTemps(job, pool, label, [names.temp, names.hold]);
        const note = after.found ? `.${foundNote(names)}` : '';
        if (swapping) throw new RestoreFailed(`Couldn't swap in the restored database, so ${project.name} was left as it was: ${reason(e)}${note}`);
        throw note === '' ? e : new RestoreFailed(`${jobError(e)}${note}`);
      }
    } finally {
      await this.unstage(job.id);
    }
    await this.o.jobs.setStep(job.id, 'done').catch((e: unknown) => {
      this.logger.warn(`Restore ${job.id}: couldn't record that ${names.live} is restored: ${reason(e)}`);
    });
    await this.dropTemps(job, pool, label, [names.hold, names.old]);
  }

  /** The project's server, if it is one the owner connected, is still the one that was connected; else nothing starts. */
  private async sameServer(project: ProjectRow): Promise<void> {
    try {
      await this.o.pools.verify(project.server);
    } catch (e) {
      throw new RestoreFailed(`Nothing was changed: ${reason(e)}`);
    }
  }

  private async dropTemps(job: RestoreJobRow, pool: pg.Pool, label: string, databases: string[]): Promise<void> {
    for (const db of databases) {
      await this.admin.dropTempDatabase(pool, db).catch((e: unknown) => {
        this.logger.warn(`Restore ${job.id}: couldn't drop ${db} on ${label}; drop it by hand: ${reason(e)}`);
      });
    }
  }

  /**
   * After a step reported an error (`e`) with the live database possibly away. `landed`: the swap had gone through all
   * the same. Otherwise the live database is back under its name; `found`: somebody else's had it (putBackAdopted).
   * Throws LeftForRecovery when neither can be done.
   */
  private async adoptedAfterError(
    job: RestoreJobRow, project: ProjectRow, pool: pg.Pool, names: SwapNames, oids: SwapOids, e: unknown,
  ): Promise<{ landed: boolean; found: boolean }> {
    try {
      if (await this.adopted.movedIn(pool, names, oids)) {
        this.logger.warn(`Restore ${job.id}: the swap of ${names.live} on ${serverLabel(project)} reported an error after it had gone through, `
          + `so the restored database is live: ${reason(e)}`);
        return { landed: true, found: false };
      }
      return { landed: false, found: await this.adopted.putBackAdopted(pool, names, oids) };
    } catch (pe) {
      throw new LeftForRecovery(`Restore ${job.id}: the restore over ${names.live} on ${serverLabel(project)} failed (${reason(e)}) and checking `
        + `or putting it back failed too (${reason(pe)}); it is tried again until it works`);
    }
  }

  /**
   * After swapDatabase reported an error (`e`). True when its last rename landed all the same (the reply was lost, say). Otherwise the live database gets its name back and takes connections again, and it is false. Throws
   * LeftForRecovery when neither can be done.
   */
  private async landedAfterError(job: RestoreJobRow, project: ProjectRow, pool: pg.Pool, e: unknown): Promise<boolean> {
    const names = { live: project.dbName, old: oldDbName(job.id), temp: tempDbName(job.id) };
    try {
      if (await swapLanded(this.admin, pool, names)) {
        this.logger.warn(`Restore ${job.id}: the swap of ${project.dbName} on ${serverLabel(project)} reported an error `
          + `after its last rename had landed, so the restored database is live: ${reason(e)}`);
        return true;
      }
      await putBack(this.admin, pool, names.live, names.old);
      return false;
    } catch (pe) {
      throw new LeftForRecovery(`Restore ${job.id}: the swap of ${project.dbName} on ${serverLabel(project)} failed `
        + `(${reason(e)}) and checking or putting it back failed too (${reason(pe)}); startup recovery will put it back`);
    }
  }

  /**
   * Pauses the project's app: its role may not log in and its sessions on the live database are ended, twice (see
   * PAUSE_SETTLE_MS). pg_dump logs in as the admin, which the limit doesn't stop.
   */
  private async pause(pool: pg.Pool, project: ProjectRow): Promise<void> {
    await this.admin.pauseRole(pool, { role: project.roleName, db: project.dbName });
    await sleep(PAUSE_SETTLE_MS);
    await this.admin.pauseRole(pool, { role: project.roleName, db: project.dbName });
  }

  /**
   * Lifts the pause: the connection limit Basalt stores for the project (read again: the latest). If that fails three
   * times, the job is left running so that startup recovery lifts it. `cause`: the failure this lift follows, if any.
   */
  private async lift(job: RestoreJobRow, pool: pg.Pool, project: ProjectRow, cause?: unknown): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        const limit = (await this.o.projectRepo.get(project.id))?.connectionLimit ?? project.connectionLimit;
        await this.admin.setConnectionLimit(pool, { role: project.roleName, limit });
        return;
      } catch (e) {
        if (attempt < RETRY_ATTEMPTS) {
          await sleep(RETRY_BACKOFF_MS * attempt);
          continue;
        }
        const after = cause === undefined ? '' : ` (after: ${reason(cause)})`;
        throw new LeftForRecovery(`Restore ${job.id}: couldn't let ${project.roleName} on Postgres ${project.majorVersion} `
          + `connect again${after}: ${reason(e)}; startup recovery will`);
      }
    }
  }

  /** creating → loading → checking. Any failure drops the new project. */
  private async intoNew(job: RestoreJobRow, plan: Plan): Promise<void> {
    await this.o.jobs.setStep(job.id, 'creating');
    const made = await this.o.projects.createForRestore({ name: plan.targetName, majorVersion: plan.targetMajor });
    const { project, password } = made;
    try {
      await this.o.jobs.setStep(job.id, 'loading', { targetProjectId: project.id });
      const source = await this.verified(job, plan);
      const loaded = await this.pgRestore(source.from, {
        major: project.majorVersion, database: project.dbName, login: { user: project.roleName, password },
      }, project);
      await this.o.jobs.setStep(job.id, 'checking');
      this.check(plan.backup, source.verified, loaded);
    } catch (e) {
      await made.rollback().catch((re: unknown) => {
        this.logger.error(`Restore ${job.id}: couldn't remove the half-restored project ${project.name}; delete it by hand: ${reason(re)}`);
      });
      throw e;
    } finally {
      await this.unstage(job.id);
    }
  }

  /**
   * The archive's bytes, checked against the row's sha256 before pg_restore sees any of them: a backup in the folder
   * is read once to hash it; a cloud backup is downloaded into the folder while hashing, and pg_restore reads that copy.
   */
  private async verified(job: RestoreJobRow, plan: Plan): Promise<{ from: { store: BackupStore; key: string }; verified: PutResult }> {
    const { backup, store } = plan;
    if (backup.location !== 'local') {
      // The disk may have filled while the job waited its turn: stageVerified checks it again.
      const from = { store: this.local, key: stagingKey(job.id) };
      return { from, verified: await stageVerified(this.local, { store, key: backup.storageKey }, from.key, backup) };
    }
    let verified: PutResult;
    try {
      verified = await digest(await store.get(backup.storageKey));
    } catch (e) {
      throw new RestoreFailed(`Couldn't read the backup: ${reason(e)}`);
    }
    if (verified.sha256 !== backup.sha256) throw new RestoreFailed(CHECKSUM_MISMATCH);
    return { from: { store, key: backup.storageKey }, verified };
  }

  /**
   * Feeds the verified copy to pg_restore, logged in as the project role (never the password in a message); resolves
   * with the hash of the bytes pg_restore read.
   */
  private async pgRestore(
    from: { store: BackupStore; key: string },
    target: { major: number; database: string; login: { user: string; password: string } },
    subject: LoginSubject,
  ): Promise<PutResult> {
    const watch = { every: this.o.diskCheckMs ?? DISK_CHECK_MS, stopIf: () => this.diskLow() };
    try {
      return await loadArchive(this.o.tools, from, target, restoreArgs(null), watch);
    } catch (e) {
      // A Postgres started before M3 lacks the rule that lets a project role log in from Basalt's address: it picks
      // the rules up when it restarts (final review I4).
      if (e instanceof ToolError && HBA_REFUSED.test(e.message)) {
        throw new RestoreFailed(`Postgres ${target.major} refused the restore's login: its access rules are older than this `
          + `version of Basaltdb. Run \`docker compose restart basalt-pg${target.major}\` once, at a quiet time (that version's `
          + 'apps reconnect within seconds), then restore again.');
      }
      if (e instanceof ToolError && PASSWORD_REFUSED.test(e.message)) throw new RestoreFailed(passwordRefusedMessage(subject));
      throw e;
    }
  }

  /**
   * The disk Postgres writes to, as the stats sampler last saw it: the live databases share it, so a restore must
   * leave the 15% floor free. Unknown until the sampler's first reading.
   */
  private disk(): { free: number; total: number } | null {
    const { diskTotalBytes: total, diskUsedBytes: used } = this.o.vps.latest();
    return total === null || used === null ? null : { free: total - used, total };
  }

  /** Refused before anything is created: the load needs `dbBytes` × 1.2 + 256 MiB above the 15% floor. */
  private ensureRestoreRoom(dbBytes: number, what: string): void {
    const disk = this.disk();
    if (!disk) return;
    const needed = dbBytes * RESTORE_ROOM_FACTOR + RESTORE_ROOM_EXTRA + DISK_FLOOR * disk.total;
    if (disk.free < needed) {
      throw new AppError(409, 'not_enough_disk', `Not enough disk space to restore ${what}: ${formatBytes(disk.free)} free, `
        + `${formatBytes(needed)} needed (the database it holds × 1.2, plus 256 MiB, plus the 15% of the disk always kept free)`);
    }
  }

  /** While pg_restore loads: the message that stops it once the disk is down to the 15% floor. */
  private diskLow(): string | null {
    const disk = this.disk();
    if (!disk || disk.free >= DISK_FLOOR * disk.total) return null;
    return `Stopped: the disk is down to 15% free (${formatBytes(disk.free)} free of ${formatBytes(disk.total)}), `
      + 'so the restore was cancelled before it changed anything.';
  }

  /** The bytes pg_restore read are the ones checked before it ran, and those are the backup's. */
  private check(backup: SucceededBackup, verified: PutResult, loaded: PutResult): void {
    checkLoaded(backup.sha256, verified, loaded);
  }

  private async unstage(jobId: number): Promise<void> {
    await this.local.delete(stagingKey(jobId)).catch((e: unknown) => {
      this.logger.warn(`Restore ${jobId}: couldn't remove the downloaded copy of the backup: ${reason(e)}`);
    });
  }

  /** Cleans up after an interrupted replace. `succeeded`: the restore had in fact gone through. `note` follows the error. */
  private async recoverReplace(job: RestoreJobRow): Promise<{ succeeded: boolean; note: string }> {
    // Nothing is made on the server before `creating` is recorded.
    if (job.step === 'starting') return { succeeded: false, note: '' };
    const { server, label, db, project } = await this.liveOf(job);
    const pool = this.o.pools.get(server);
    if (project?.source === 'adopted') return this.recoverAdopted(job, project, pool);
    const names = { live: db, old: oldDbName(job.id), temp: tempDbName(job.id) };
    let succeeded = job.step === 'done';
    if (job.step === 'swapping') {
      succeeded = await swapLanded(this.admin, pool, names);
      if (!succeeded) {
        await putBack(this.admin, pool, names.live, names.old);
        if (await this.admin.databaseExists(pool, names.old)) {
          this.logger.warn(`Restore ${job.id}: ${names.old} on ${label} is not the database the restore replaced `
            + `(${names.temp} was still there); it is left as it is: look at it, then drop it by hand`);
        }
      }
    }
    // Nothing has written to the replaced copy since the "Before restore" backup (the app was paused).
    if (succeeded) await this.admin.dropTempDatabase(pool, names.old);
    await this.admin.dropTempDatabase(pool, names.temp);
    if (project) await this.admin.setConnectionLimit(pool, { role: project.roleName, limit: project.connectionLimit });
    return { succeeded, note: '' };
  }

  /** recoverReplace, over an adopted database: which database is the live one is decided by its id, never by a name. */
  private async recoverAdopted(job: RestoreJobRow, project: ProjectRow, pool: pg.Pool): Promise<{ succeeded: boolean; note: string }> {
    await this.o.pools.verify(project.server);
    const names = swapNames(job.id, project.dbName);
    let succeeded = job.step === 'done';
    let found = false;
    // The live database is already away while the "Before restore" backup is taken.
    if (job.step === 'swapping' || job.step === 'pre-backup') {
      if (job.oids === null) throw new Error('which database was live was not recorded');
      succeeded = await this.adopted.movedIn(pool, names, job.oids);
      if (!succeeded) found = await this.adopted.putBackAdopted(pool, names, job.oids);
    }
    if (succeeded) await this.admin.dropTempDatabase(pool, names.old);
    await this.admin.dropTempDatabase(pool, names.temp);
    await this.admin.dropTempDatabase(pool, names.hold);
    return { succeeded, note: found ? foundNote(names) : '' };
  }

  /** Cleans up after an interrupted restore into new; true when the project had loaded and only finishing was left. */
  private async recoverNew(job: RestoreJobRow): Promise<boolean> {
    const project = job.targetProjectId === null ? null : await this.o.projectRepo.get(job.targetProjectId);
    if (!project) return false;
    // At `checking`, pg_restore had loaded every byte, and those were checked against the row's sha256 before it ran.
    if (job.step === 'checking' && project.status === 'ready'
      && await this.admin.databaseExists(this.o.pools.get(project.server), project.dbName)) {
      return true;
    }
    await this.o.projects.dropRestored(project);
    return false;
  }

  /** The server and name of the database a replace job was restoring over, and its project while that exists. */
  private async liveOf(job: RestoreJobRow): Promise<{ server: ServerRef; label: string; db: string; project: ProjectRow | null }> {
    const project = job.targetProjectId === null ? null : await this.o.projectRepo.get(job.targetProjectId);
    if (project) return { server: project.server, label: serverLabel(project), db: project.dbName, project };
    const backup = await this.o.repo.get(job.backupId);
    // An adopted project can't be removed while its restore is unfinished (ProjectService.forget), so this was Basalt's own.
    if (backup) return { server: backup.majorVersion, label: `Postgres ${backup.majorVersion}`, db: backup.dbName, project: null };
    throw new Error('neither its project nor its backup is known any more');
  }
}
