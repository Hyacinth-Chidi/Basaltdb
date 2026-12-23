import { Writable, type Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type pg from 'pg';
import { z } from 'zod';
import type { RestoreJobView, RestoreRequest } from '@basalt/shared';
import { audit } from '../audit/audit.js';
import type { Config } from '../config.js';
import { AppError } from '../errors.js';
import type { HbaLogger } from '../hba/manager.js';
import type { VpsSource } from '../http/app.js';
import { restoreProjectName, validateProjectName } from '../projects/names.js';
import {
  allowConnections, createDatabaseFor, databaseExists, databaseSize, dbOrRoleExists, dropOwnedProject, dropTempDatabase,
  renameDatabase, swapDatabase,
} from '../projects/pg-admin.js';
import type { ProjectRepo, ProjectRow } from '../projects/repo.js';
import type { ProjectService } from '../projects/service.js';
import type { AdminPools } from '../servers/admin-pools.js';
import type { ServerRegistry } from '../servers/registry.js';
import type { SettingsRepo } from '../settings/settings-repo.js';
import { formatBytes, LocalStore } from './local-store.js';
import { restoreArgs, ToolError, type PgTools, type ToolRun, type ToolTarget } from './pg-tools.js';
import type { JobQueue } from './queue.js';
import type { BackupRepo, BackupRow, RestoreJobRepo, RestoreJobRow, RestoreMode } from './repo.js';
import { BackupBusy, type BackupService } from './service.js';
import { hashingCounter, StorageError, type BackupStore, type PutResult } from './store.js';

const MiB = 1024 * 1024;
/** A replace needs room on the VPS for a second copy of the database while it loads, with a margin. */
const REPLACE_ROOM_FACTOR = 1.2;
const REPLACE_ROOM_EXTRA = 256 * MiB;
const CHECKSUM_MISMATCH = "The backup doesn't match its checksum: it changed after it was taken, so it wasn't restored.";

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const tempDbName = (jobId: number): string => `basalt_restore_${jobId}`;
const oldDbName = (jobId: number): string => `basalt_old_${jobId}`;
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

/** Putting the live database back after a failed swap failed too: the job stays running for startup recovery. */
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
    if (e instanceof StorageError && e.kind === 'disk_full') throw new RestoreFailed(e.message);
    throw new RestoreFailed(`Couldn't read the backup: ${reason(e)}`);
  }
  if (verified.sha256 !== expected.sha256) throw new RestoreFailed(CHECKSUM_MISMATCH);
  return verified;
}

/** Feeds an already verified copy to pg_restore with `args`; resolves with the hash of the bytes pg_restore read. */
export async function loadArchive(tools: PgTools, from: { store: BackupStore; key: string }, target: ToolTarget, args: string[]): Promise<PutResult> {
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
  // A pg_restore that fails stops reading, which breaks the pipe: its own error is the one that matters. A read that
  // fails ends pg_restore's input, so pg_restore fails as well (one transaction: nothing is left half-loaded).
  const [restored, fed] = await Promise.allSettled([run.done, pipeline(input, counter, run.stdin)]);
  if (restored.status === 'rejected') throw restored.reason;
  if (fed.status === 'rejected') throw new RestoreFailed(`Couldn't read the backup: ${reason(fed.reason)}`);
  return counter.result();
}

/** The bytes pg_restore read are the ones checked before it ran, and those are the backup's (`sha256`). */
export function checkLoaded(sha256: string, verified: PutResult, loaded: PutResult): void {
  if (verified.sha256 !== sha256 || loaded.sha256 !== sha256 || loaded.sizeBytes !== verified.sizeBytes) {
    throw new RestoreFailed(CHECKSUM_MISMATCH);
  }
}

/** After a failed or interrupted swap: the live database under its own name, taking connections again. */
async function putBack(pool: pg.Pool, live: string, old: string): Promise<void> {
  if (!(await databaseExists(pool, live))) {
    if (!(await databaseExists(pool, old))) throw new Error(`neither ${live} nor ${old} exists`);
    await renameDatabase(pool, old, live);
  }
  await allowConnections(pool, live);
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
}

/**
 * Restores a backup into a new project, or over a project's database, never in place: a replace loads into
 * basalt_restore_<job> and swaps it in by renaming, so the live database is untouched until the backup has fully loaded
 * and checked out. Each restore runs through the JobQueue under the project's key.
 *
 * pg_restore runs the archive's SQL in a basalt_admin session (`--role` is not a boundary against a crafted archive),
 * so an archive's bytes are checked against the backup row's sha256 before pg_restore sees any of them: a backup in
 * the folder is hashed in a read of its own, and a cloud backup is downloaded into the folder while hashing, and
 * pg_restore reads that verified copy.
 */
export class RestoreService {
  private readonly local: LocalStore;
  private readonly logger: HbaLogger;

  constructor(private readonly o: RestoreServiceOptions) {
    this.local = o.local ?? new LocalStore(o.config.localBackupDir);
    this.logger = o.logger;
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
   * At startup, before any job runs, for each running job: a live database a swap had renamed away gets its name back
   * and takes connections again; a leftover basalt_restore_<job> is dropped; the project a restore into new was
   * loading is dropped; a downloaded copy is removed. Then the job fails with "Interrupted by a restart". A job whose
   * cleanup fails stays running, for the next start.
   */
  async recoverInterrupted(): Promise<void> {
    for (const job of await this.o.jobs.listRunning()) {
      try {
        if (job.mode === 'replace') await this.recoverReplace(job);
        else await this.recoverNew(job);
        await this.local.delete(stagingKey(job.id));
        await this.o.jobs.fail(job.id, 'Interrupted by a restart');
        await audit(this.o.meta, {
          action: 'restore.failed', target: job.targetName, detail: { mode: job.mode, backupId: job.backupId, target: job.targetName },
        });
        this.logger.warn(`Restore ${job.id} of ${job.targetName} was interrupted by a restart and is now marked failed`);
      } catch (e) {
        this.logger.error(`Could not clean up interrupted restore ${job.id} of ${job.targetName}; it stays running until the next start: ${reason(e)}`);
      }
    }
  }

  private async plan(backupId: number, req: z.infer<typeof requestSchema>): Promise<Plan> {
    const row = await this.o.repo.get(backupId);
    if (!row) throw new AppError(404, 'not_found', 'No such backup.');
    const refuse = (message: string) => new AppError(409, 'not_restorable', message);
    if (row.kind === 'meta') throw refuse("This is a backup of Basalt's own data, which only `basalt restore-from-storage` restores.");
    if (row.status === 'running') throw refuse('This backup is still running.');
    if (row.status === 'failed') throw refuse("This backup failed, so there's nothing to restore.");
    if (row.sha256 === null || row.projectName === null) throw refuse('This backup has no checksum to check it against.');
    const backup = row as SucceededBackup;
    const store = await this.o.backups.storeAt(backup.location);
    if (!store) throw refuse("This backup is in previous storage, which Basalt can't reach any more.");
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
    const pool = await this.online(project.majorVersion);
    const { diskTotalBytes: total, diskUsedBytes: used } = this.o.vps.latest();
    if (total !== null && used !== null) {
      const free = total - used;
      const needed = (await databaseSize(pool, project.dbName)) * REPLACE_ROOM_FACTOR + REPLACE_ROOM_EXTRA;
      if (free < needed) {
        throw new AppError(409, 'not_enough_disk', `Not enough disk space to restore over ${project.name}: ${formatBytes(free)} free, `
          + `${formatBytes(needed)} needed (a second copy of the database while it loads, plus 256 MiB)`);
      }
    }
    await this.ensureDownloadRoom(backup);
    return { mode: 'replace', backup, store, key: project.name, targetName: project.name, project, targetMajor: project.majorVersion };
  }

  private async planNew(backup: SucceededBackup, store: BackupStore, requested: number | undefined): Promise<Plan> {
    // The backup's project, while it exists, is busy for as long as this restore is queued or running.
    const key = backup.projectId === null ? null : backup.projectName;
    if (key !== null && this.o.queue.busy(key)) throw new BackupBusy(key);
    const targetMajor = await this.targetMajor(backup.majorVersion, requested);
    const targetName = restoreProjectName(backup.projectName, backup.startedAt);
    const checked = validateProjectName(targetName);
    if (!checked.ok) throw new AppError(400, 'name_invalid', checked.message);
    if (await this.o.projectRepo.getReady(targetName)) throw new AppError(409, 'name_taken', `A project named “${targetName}” already exists.`);
    if (await dbOrRoleExists(this.o.pools.get(targetMajor), checked.dbName, checked.dbName)) {
      throw new AppError(409, 'name_taken', `A database or user named ${checked.dbName} already exists on Postgres ${targetMajor}.`);
    }
    await this.ensureDownloadRoom(backup);
    return { mode: 'new', backup, store, key, targetName, project: null, targetMajor };
  }

  /** The version asked for (never older than the backup's), else the backup's if running, else the next running one up. */
  private async targetMajor(from: number, requested: number | undefined): Promise<number> {
    if (requested !== undefined) {
      if (requested < from) {
        throw new AppError(400, 'invalid_input', `This backup is from Postgres ${from}, so it can only be restored onto Postgres ${from} or newer.`);
      }
      await this.online(requested);
      return requested;
    }
    const enabled = (await this.o.registry.listManaged()).filter((s) => s.status !== 'disabled' && s.majorVersion >= from);
    for (const s of enabled) {
      if (await this.online(s.majorVersion).then(() => true, () => false)) return s.majorVersion;
    }
    throw new AppError(409, 'version_unavailable', `No Postgres ${from} or newer is running right now.`);
  }

  /** The server's admin pool, when the version is enabled in Basalt and its server answers. */
  private async online(major: number): Promise<pg.Pool> {
    const unavailable = new AppError(409, 'version_unavailable', `Postgres ${major} isn’t running right now.`);
    if (!(await this.o.registry.managedServer(major))) throw unavailable;
    try {
      const pool = this.o.pools.get(major);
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
      if (e instanceof LeftForRecovery) return this.logger.error(e.message);
      return this.failed(job, plan, ctx, jobError(e));
    }
    try {
      await this.o.jobs.finish(job.id);
      await audit(this.o.meta, { action: 'restore.succeeded', target: plan.targetName, ip: ctx.ip, detail: this.detail(plan) });
    } catch (e) {
      this.logger.error(`Restore ${job.id} of ${plan.targetName} finished, but that couldn't be recorded: ${reason(e)}`);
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
   * pre-backup → loading (into basalt_restore_<job>) → checking → swapping. Before the swap, a failure drops the
   * temporary database and leaves the live one untouched; a failed swap puts the live database back, unless its last
   * rename had landed, in which case the restore stands.
   */
  private async replace(job: RestoreJobRow, plan: Plan): Promise<void> {
    // It may have changed while the job waited its turn.
    const project = await this.o.projectRepo.get(plan.project!.id);
    if (!project) throw new RestoreFailed(`${plan.targetName} was deleted before the restore could start.`);
    if (project.status !== 'ready') throw new RestoreFailed(`${plan.targetName} was being changed when the restore's turn came, so nothing was restored.`);
    await this.o.jobs.setStep(job.id, 'pre-backup');
    let pre: BackupRow;
    try {
      pre = await this.o.backups.backupProject(project, 'pre-restore', { inQueue: true });
    } catch (e) {
      throw new RestoreFailed(`The backup before the restore failed, so nothing was changed: ${reason(e)}`);
    }

    const tempDb = tempDbName(job.id);
    const oldDb = oldDbName(job.id);
    const pool = this.o.pools.get(project.majorVersion);
    await this.o.jobs.setStep(job.id, 'loading', { preBackupId: pre.id, tempDb });
    let swapping = false;
    try {
      const source = await this.verified(job, plan);
      await createDatabaseFor(pool, { db: tempDb, owner: project.roleName });
      const loaded = await this.pgRestore(source.from, { major: project.majorVersion, database: tempDb, role: project.roleName });
      await this.o.jobs.setStep(job.id, 'checking');
      this.check(plan.backup, source.verified, loaded);
      await this.o.jobs.setStep(job.id, 'swapping', { oldDb });
      swapping = true;
      await swapDatabase(pool, { live: project.dbName, incoming: tempDb, old: oldDb });
    } catch (e) {
      // A swap whose last rename landed all the same has restored the project: carry on as after a swap without error.
      if (!swapping || !(await this.swapLanded(job, project, pool, oldDb, e))) {
        await dropTempDatabase(pool, tempDb).catch((de: unknown) => {
          this.logger.warn(`Restore ${job.id}: couldn't drop ${tempDb} on Postgres ${project.majorVersion}; drop it by hand: ${reason(de)}`);
        });
        throw swapping ? new RestoreFailed(`Couldn't swap in the restored database, so ${project.name} was left as it was: ${reason(e)}`) : e;
      }
    } finally {
      await this.unstage(job.id);
    }
    // The restored database is live: the restore has succeeded, whatever happens to the old copy.
    await dropTempDatabase(pool, oldDb).catch((e: unknown) => {
      this.logger.warn(`Restore ${job.id}: ${project.dbName} is restored, but the old copy ${oldDb} on Postgres `
        + `${project.majorVersion} couldn't be dropped; drop it by hand: ${reason(e)}`);
    });
  }

  /**
   * After swapDatabase reported an error (`e`). True when its last rename landed all the same (the reply was lost,
   * say): the restored database has the live name and the original is basalt_old_<job>. Otherwise the live database
   * gets its name back and takes connections again, and it is false. Throws LeftForRecovery when neither can be done.
   */
  private async swapLanded(job: RestoreJobRow, project: ProjectRow, pool: pg.Pool, oldDb: string, e: unknown): Promise<boolean> {
    try {
      // The live database is renamed away before the restored one takes its name, so both names exist only after both renames.
      if (await databaseExists(pool, project.dbName) && await databaseExists(pool, oldDb)) {
        this.logger.warn(`Restore ${job.id}: the swap of ${project.dbName} on Postgres ${project.majorVersion} reported an error `
          + `after its last rename had landed, so the restored database is live: ${reason(e)}`);
        return true;
      }
      await putBack(pool, project.dbName, oldDb);
      return false;
    } catch (pe) {
      throw new LeftForRecovery(`Restore ${job.id}: the swap of ${project.dbName} on Postgres ${project.majorVersion} failed `
        + `(${reason(e)}) and checking or putting it back failed too (${reason(pe)}); startup recovery will put it back`);
    }
  }

  /** creating → loading → checking. Any failure drops the new project. */
  private async intoNew(job: RestoreJobRow, plan: Plan): Promise<void> {
    await this.o.jobs.setStep(job.id, 'creating');
    const made = await this.o.projects.createForRestore({ name: plan.targetName, majorVersion: plan.targetMajor });
    const { project } = made;
    try {
      await this.o.jobs.setStep(job.id, 'loading', { targetProjectId: project.id });
      const source = await this.verified(job, plan);
      const loaded = await this.pgRestore(source.from, { major: project.majorVersion, database: project.dbName, role: project.roleName });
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

  /** Feeds the verified copy to pg_restore as `role`; resolves with the hash of the bytes pg_restore read. */
  private async pgRestore(from: { store: BackupStore; key: string }, target: { major: number; database: string; role: string }): Promise<PutResult> {
    return loadArchive(this.o.tools, from, { major: target.major, database: target.database }, restoreArgs(target.role));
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

  private async recoverReplace(job: RestoreJobRow): Promise<void> {
    // Nothing is made on the server before `loading` is recorded.
    if (job.step === 'starting' || job.step === 'pre-backup') return;
    const { major, db } = await this.liveOf(job);
    const pool = this.o.pools.get(major);
    const oldDb = oldDbName(job.id);
    if (job.step === 'swapping') {
      await putBack(pool, db, oldDb);
      if (await databaseExists(pool, oldDb)) {
        // Both names exist only once the swap had completed: the old copy is what the restore replaced.
        this.logger.warn(`Restore ${job.id}: ${db} on Postgres ${major} had already been swapped in; the database it `
          + `replaced is left as ${oldDb}; drop it by hand once it isn't needed`);
      }
    }
    await dropTempDatabase(pool, tempDbName(job.id));
  }

  private async recoverNew(job: RestoreJobRow): Promise<void> {
    const project = job.targetProjectId === null ? null : await this.o.projectRepo.get(job.targetProjectId);
    if (!project) return;
    await dropOwnedProject(this.o.pools.get(project.majorVersion), {
      db: project.dbName, role: project.roleName, marker: `basalt:project:${project.id}`,
    });
    await this.o.projectRepo.delete(project.id);
  }

  /** The server and name of the database a replace job was restoring over. */
  private async liveOf(job: RestoreJobRow): Promise<{ major: number; db: string }> {
    const project = job.targetProjectId === null ? null : await this.o.projectRepo.get(job.targetProjectId);
    if (project) return { major: project.majorVersion, db: project.dbName };
    const backup = await this.o.repo.get(job.backupId);
    if (backup) return { major: backup.majorVersion, db: backup.dbName };
    throw new Error('neither its project nor its backup is known any more');
  }
}
