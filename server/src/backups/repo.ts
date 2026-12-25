import type pg from 'pg';
import type { BackupKind, BackupStatus, RestoreStep } from '@basalt/shared';
import type { SwapOids } from '../projects/adopted-db.js';

export interface BackupRow {
  id: number; projectId: number | null; projectName: string | null; dbName: string; roleName: string | null;
  majorVersion: number; kind: BackupKind; status: BackupStatus; location: string; storageKey: string;
  sizeBytes: number | null; sha256: string | null; error: string | null; attempt: number;
  startedAt: Date; finishedAt: Date | null; expiresAt: Date | null;
  /** pg_database_size when it was backed up (null if unknown): what a restore of it needs room for. */
  dbSizeBytes: number | null;
}

export interface NewBackup {
  projectId: number | null; projectName: string | null; dbName: string; roleName: string | null; majorVersion: number;
  kind: BackupKind; location: string; storageKey: string; attempt?: number;
  /** From nextId(), when the storage key has to name the row's id. */
  id?: number;
}

interface Raw {
  id: number; project_id: number | null; project_name: string | null; db_name: string; role_name: string | null;
  major_version: number; kind: BackupKind; status: BackupStatus; location: string; storage_key: string;
  size_bytes: string | null; sha256: string | null; error: string | null; attempt: number;
  started_at: Date; finished_at: Date | null; expires_at: Date | null; db_size_bytes: string | null;
}

const toBackup = (r: Raw): BackupRow => ({
  id: r.id, projectId: r.project_id, projectName: r.project_name, dbName: r.db_name, roleName: r.role_name,
  majorVersion: r.major_version, kind: r.kind, status: r.status, location: r.location, storageKey: r.storage_key,
  sizeBytes: r.size_bytes === null ? null : Number(r.size_bytes), sha256: r.sha256, error: r.error, attempt: r.attempt,
  startedAt: r.started_at, finishedAt: r.finished_at, expiresAt: r.expires_at,
  dbSizeBytes: r.db_size_bytes === null ? null : Number(r.db_size_bytes),
});

export class BackupRepo {
  constructor(private readonly meta: pg.Pool) {}

  private async one(sql: string, params: unknown[]): Promise<BackupRow> {
    const { rows } = await this.meta.query<Raw>(sql, params);
    return toBackup(rows[0]!);
  }

  /** Reserves the id of a row about to be inserted. */
  async nextId(): Promise<number> {
    const { rows } = await this.meta.query<{ id: number }>("select nextval(pg_get_serial_sequence('backup', 'id'))::int as id");
    return rows[0]!.id;
  }

  insertRunning(b: NewBackup): Promise<BackupRow> {
    return this.one(
      `insert into backup (id, project_id, project_name, db_name, role_name, major_version, kind, location, storage_key, attempt)
       values (coalesce($10::int, nextval(pg_get_serial_sequence('backup', 'id'))), $1, $2, $3, $4, $5, $6, $7, $8, $9) returning *`,
      [b.projectId, b.projectName, b.dbName, b.roleName, b.majorVersion, b.kind, b.location, b.storageKey, b.attempt ?? 1, b.id ?? null],
    );
  }

  finish(id: number, r: { sizeBytes: number; sha256: string; dbSizeBytes?: number | null }): Promise<BackupRow> {
    return this.one(
      `update backup set status = 'succeeded', size_bytes = $2, sha256 = $3, db_size_bytes = $4, error = null, finished_at = now()
       where id = $1 returning *`,
      [id, r.sizeBytes, r.sha256, r.dbSizeBytes ?? null],
    );
  }

  fail(id: number, error: string): Promise<BackupRow> {
    return this.one("update backup set status = 'failed', error = $2, finished_at = now() where id = $1 returning *", [id, error]);
  }

  async get(id: number): Promise<BackupRow | null> {
    const { rows } = await this.meta.query<Raw>('select * from backup where id = $1', [id]);
    return rows[0] ? toBackup(rows[0]) : null;
  }

  async listForProject(projectId: number, limit: number): Promise<BackupRow[]> {
    const { rows } = await this.meta.query<Raw>(
      'select * from backup where project_id = $1 order by started_at desc, id desc limit $2', [projectId, limit],
    );
    return rows.map(toBackup);
  }

  /** Rows with no live project: deleted projects' backups and meta backups, newest first. */
  async pageOther(filter: { before?: number; limit: number }): Promise<BackupRow[]> {
    const { rows } = await this.meta.query<Raw>(
      `select * from backup where project_id is null and ($1::int is null or id < $1) order by id desc limit $2`,
      [filter.before ?? null, filter.limit],
    );
    return rows.map(toBackup);
  }

  async latestSucceeded(projectId: number): Promise<BackupRow | null> {
    const { rows } = await this.meta.query<Raw>(
      "select * from backup where project_id = $1 and status = 'succeeded' order by started_at desc, id desc limit 1", [projectId],
    );
    return rows[0] ? toBackup(rows[0]) : null;
  }

  /**
   * The newest succeeded backup of one of `kinds` in `location`: of the project, or with `null`, of no project
   * (Basalt's own database with `['meta']`).
   */
  async latestSucceededIn(projectId: number | null, location: string, kinds: readonly BackupKind[]): Promise<BackupRow | null> {
    const { rows } = await this.meta.query<Raw>(
      `select * from backup
       where status = 'succeeded' and location = $2 and kind = any($3::text[]) and project_id is not distinct from $1::int
       order by started_at desc, id desc limit 1`,
      [projectId, location, kinds],
    );
    return rows[0] ? toBackup(rows[0]) : null;
  }

  /** The newest backup of any status, leaving out meta backups. */
  async latestAttempt(projectId: number): Promise<BackupRow | null> {
    const { rows } = await this.meta.query<Raw>(
      "select * from backup where project_id = $1 and kind <> 'meta' order by started_at desc, id desc limit 1", [projectId],
    );
    return rows[0] ? toBackup(rows[0]) : null;
  }

  /** The project is about to be deleted; its rows outlive it (the FK nulls project_id) and expire at `expiresAt`. */
  async orphanProject(projectId: number, expiresAt: Date): Promise<void> {
    await this.meta.query('update backup set expires_at = $2 where project_id = $1', [projectId, expiresAt]);
  }

  async listRunning(): Promise<BackupRow[]> {
    const { rows } = await this.meta.query<Raw>("select * from backup where status = 'running' order by id");
    return rows.map(toBackup);
  }

  /** Every row, for retention. */
  async listAll(): Promise<BackupRow[]> {
    const { rows } = await this.meta.query<Raw>('select * from backup order by id');
    return rows.map(toBackup);
  }

  /** For each of the projects that has backups: its newest attempt (of any status, never meta) and when its newest succeeded one started. */
  async latestByProject(projectIds: number[]): Promise<Map<number, { attempt: BackupRow; lastGoodAt: Date | null }>> {
    const { rows } = await this.meta.query<Raw & { last_good_at: Date | null }>(
      `select distinct on (b.project_id) b.*, g.last_good_at
       from backup b
       left join (select project_id, max(started_at) as last_good_at from backup
                  where status = 'succeeded' and project_id = any($1::int[]) group by project_id) g on g.project_id = b.project_id
       where b.project_id = any($1::int[]) and b.kind <> 'meta'
       order by b.project_id, b.started_at desc, b.id desc`,
      [projectIds],
    );
    return new Map(rows.map((r) => [r.project_id!, { attempt: toBackup(r), lastGoodAt: r.last_good_at }]));
  }

  async markRunningFailed(reason: string): Promise<number> {
    const r = await this.meta.query(
      "update backup set status = 'failed', error = $1, finished_at = now() where status = 'running'", [reason],
    );
    return r.rowCount ?? 0;
  }

  async delete(id: number): Promise<void> {
    await this.meta.query('delete from backup where id = $1', [id]);
  }

  async stats(projectId: number): Promise<{ count: number; bytes: number }> {
    const { rows } = await this.meta.query<{ n: string; bytes: string }>(
      "select count(*) as n, coalesce(sum(size_bytes), 0) as bytes from backup where project_id = $1 and status = 'succeeded'", [projectId],
    );
    return { count: Number(rows[0]!.n), bytes: Number(rows[0]!.bytes) };
  }

  async bytesIn(location: string): Promise<number> {
    const { rows } = await this.meta.query<{ bytes: string }>(
      "select coalesce(sum(size_bytes), 0) as bytes from backup where location = $1 and status = 'succeeded'", [location],
    );
    return Number(rows[0]!.bytes);
  }

  /** Rows only, no files: disaster recovery forgets a location it can't reach. */
  async deleteInLocation(location: string): Promise<number> {
    const r = await this.meta.query('delete from backup where location = $1', [location]);
    return r.rowCount ?? 0;
  }
}

export type RestoreMode = 'new' | 'replace';
export interface RestoreJobRow {
  id: number; backupId: number; mode: RestoreMode; sourceProjectId: number | null; targetProjectId: number | null;
  targetName: string; status: BackupStatus; step: RestoreStep; tempDb: string | null; oldDb: string | null;
  preBackupId: number | null; error: string | null; startedAt: Date; finishedAt: Date | null;
  /** A replace over an adopted database: recorded before that is moved. */
  oids: SwapOids | null;
}
export interface NewRestoreJob {
  backupId: number; mode: RestoreMode; sourceProjectId: number | null; targetProjectId: number | null; targetName: string;
}
export interface RestoreStepExtra { tempDb?: string; oldDb?: string; preBackupId?: number; targetProjectId?: number; oids?: SwapOids }

interface RawJob {
  id: number; backup_id: number; mode: RestoreMode; source_project_id: number | null; target_project_id: number | null;
  target_name: string; status: BackupStatus; step: RestoreStep; temp_db: string | null; old_db: string | null;
  pre_backup_id: number | null; error: string | null; started_at: Date; finished_at: Date | null;
  live_oid: number | null; temp_oid: number | null; hold_oid: number | null;
}
const toJob = (r: RawJob): RestoreJobRow => ({
  id: r.id, backupId: r.backup_id, mode: r.mode, sourceProjectId: r.source_project_id, targetProjectId: r.target_project_id,
  targetName: r.target_name, status: r.status, step: r.step, tempDb: r.temp_db, oldDb: r.old_db,
  preBackupId: r.pre_backup_id, error: r.error, startedAt: r.started_at, finishedAt: r.finished_at,
  oids: r.live_oid === null || r.temp_oid === null || r.hold_oid === null ? null : { live: r.live_oid, temp: r.temp_oid, hold: r.hold_oid },
});

export class RestoreJobRepo {
  constructor(private readonly meta: pg.Pool) {}

  private async one(sql: string, params: unknown[]): Promise<RestoreJobRow> {
    const { rows } = await this.meta.query<RawJob>(sql, params);
    return toJob(rows[0]!);
  }

  insert(j: NewRestoreJob): Promise<RestoreJobRow> {
    return this.one(
      `insert into restore_job (backup_id, mode, source_project_id, target_project_id, target_name)
       values ($1, $2, $3, $4, $5) returning *`,
      [j.backupId, j.mode, j.sourceProjectId, j.targetProjectId, j.targetName],
    );
  }

  /** Only the extras that are given change; the others keep their value. */
  setStep(id: number, step: RestoreStep, extra: RestoreStepExtra = {}): Promise<RestoreJobRow> {
    return this.one(
      `update restore_job set step = $2, temp_db = coalesce($3, temp_db), old_db = coalesce($4, old_db),
                              pre_backup_id = coalesce($5, pre_backup_id), target_project_id = coalesce($6, target_project_id),
                              live_oid = coalesce($7, live_oid), temp_oid = coalesce($8, temp_oid), hold_oid = coalesce($9, hold_oid)
       where id = $1 returning *`,
      [
        id, step, extra.tempDb ?? null, extra.oldDb ?? null, extra.preBackupId ?? null, extra.targetProjectId ?? null,
        extra.oids?.live ?? null, extra.oids?.temp ?? null, extra.oids?.hold ?? null,
      ],
    );
  }

  finish(id: number): Promise<RestoreJobRow> {
    return this.one("update restore_job set status = 'succeeded', step = 'done', finished_at = now() where id = $1 returning *", [id]);
  }

  fail(id: number, error: string): Promise<RestoreJobRow> {
    return this.one("update restore_job set status = 'failed', error = $2, finished_at = now() where id = $1 returning *", [id, error]);
  }

  async get(id: number): Promise<RestoreJobRow | null> {
    const { rows } = await this.meta.query<RawJob>('select * from restore_job where id = $1', [id]);
    return rows[0] ? toJob(rows[0]) : null;
  }

  async listRunning(): Promise<RestoreJobRow[]> {
    const { rows } = await this.meta.query<RawJob>("select * from restore_job where status = 'running' order by id");
    return rows.map(toJob);
  }
}

export interface NightlyResult { projectsTotal: number; projectsOk: number; metaOk: boolean | null; manifestOk: boolean | null }
export interface NightlyRunRow extends NightlyResult { id: number; slot: Date; startedAt: Date; finishedAt: Date | null }

export class NightlyRunRepo {
  constructor(private readonly meta: pg.Pool) {}

  /** The new run's id, or null when that slot already ran. */
  async start(slot: Date): Promise<number | null> {
    const { rows } = await this.meta.query<{ id: number }>(
      'insert into nightly_run (slot) values ($1) on conflict (slot) do nothing returning id', [slot],
    );
    return rows[0]?.id ?? null;
  }

  async finish(id: number, s: NightlyResult): Promise<void> {
    await this.meta.query(
      'update nightly_run set finished_at = now(), projects_total = $2, projects_ok = $3, meta_ok = $4, manifest_ok = $5 where id = $1',
      [id, s.projectsTotal, s.projectsOk, s.metaOk, s.manifestOk],
    );
  }

  async latest(): Promise<NightlyRunRow | null> {
    const { rows } = await this.meta.query<{
      id: number; slot: Date; started_at: Date; finished_at: Date | null; projects_total: number; projects_ok: number;
      meta_ok: boolean | null; manifest_ok: boolean | null;
    }>('select * from nightly_run order by slot desc limit 1');
    const r = rows[0];
    return r ? {
      id: r.id, slot: r.slot, startedAt: r.started_at, finishedAt: r.finished_at, projectsTotal: r.projects_total,
      projectsOk: r.projects_ok, metaOk: r.meta_ok, manifestOk: r.manifest_ok,
    } : null;
  }
}
