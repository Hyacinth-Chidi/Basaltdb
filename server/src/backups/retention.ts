import type { BackupKind, BackupStatus } from '@basalt/shared';
import type { HbaLogger } from '../hba/manager.js';
import type { ProjectRepo } from '../projects/repo.js';
import type { BackupRepo, RestoreJobRepo } from './repo.js';
import type { BackupSettings } from './settings.js';
import { StorageError, type BackupStore } from './store.js';

/**
 * Retention is the only code in Basalt that deletes backups, so every rule here leans towards keeping: a row is
 * deleted only when a rule says it has expired and nothing protects it.
 */

export interface RetentionRow {
  id: number; projectId: number | null; status: BackupStatus; startedAt: Date; location: string; expiresAt: Date | null; kind: BackupKind;
}

const DAY_MS = 86_400_000;
/** The newest succeeded backups of a project (or of Basalt's own data) that no age expires. */
const KEEP_NEWEST = 3;

const newestFirst = (a: RetentionRow, b: RetentionRow): number =>
  b.startedAt.getTime() - a.startedAt.getTime() || b.id - a.id;

/**
 * The ids of expired rows, ascending.
 * - A live project's rows (`retentionDaysByProject` has it) expire once older than its retention, except its newest 3
 *   succeeded backups of any kind, wherever they are stored (a kept row that is out of reach still counts).
 * - Basalt's own (meta) rows follow the same rule with `metaRetentionDays`.
 * - Orphans (their project was deleted) expire at `expires_at`, with no keep-3; an orphan without one never expires.
 * - Never: a running row, a row in a location that isn't reachable (previous storage), a protected row (a running
 *   restore uses it), a row of a project that isn't live (still being created or deleted), or any row of a group
 *   whose retention isn't a whole number of days of at least 1.
 */
export function selectExpired(rows: RetentionRow[], o: {
  now: Date; reachable: (location: string) => boolean; retentionDaysByProject: Map<number, number>; metaRetentionDays: number; protectedIds: Set<number>;
}): number[] {
  const now = o.now.getTime();
  const deletable = (r: RetentionRow): boolean => r.status !== 'running' && !o.protectedIds.has(r.id) && o.reachable(r.location);
  const expired: number[] = [];
  const groups = new Map<string, { days: number | undefined; rows: RetentionRow[] }>();
  const add = (key: string, days: number | undefined, r: RetentionRow): void => {
    const g = groups.get(key) ?? { days, rows: [] };
    g.rows.push(r);
    groups.set(key, g);
  };

  for (const r of rows) {
    if (r.kind === 'meta') add('meta', o.metaRetentionDays, r);
    else if (r.projectId !== null) add(`project:${r.projectId}`, o.retentionDaysByProject.get(r.projectId), r);
    else if (r.expiresAt !== null && r.expiresAt.getTime() <= now && deletable(r)) expired.push(r.id);
  }

  for (const { days, rows: group } of groups.values()) {
    if (days === undefined || !Number.isInteger(days) || days < 1) continue;
    const cutoff = now - days * DAY_MS;
    const newest = new Set(group.filter((r) => r.status === 'succeeded').sort(newestFirst).slice(0, KEEP_NEWEST).map((r) => r.id));
    for (const r of group) {
      if (!newest.has(r.id) && r.startedAt.getTime() < cutoff && deletable(r)) expired.push(r.id);
    }
  }
  return expired.sort((a, b) => a - b);
}

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The backup ids running restores use: the one being restored and the safety copy taken first. */
async function protectedIds(restores: RestoreJobRepo): Promise<Set<number>> {
  const jobs = await restores.listRunning();
  return new Set(jobs.flatMap((j) => (j.preBackupId === null ? [j.backupId] : [j.backupId, j.preBackupId])));
}

/**
 * Deletes every expired backup (selectExpired): first its file or object, then its row, so no row goes without its
 * stored copy being removed, failed rows included (a crash between the upload and finish() leaves an object behind).
 * A copy already gone (StorageError `not_found`) counts as deleted; any other storage error keeps the row, logged, for
 * the next night. A location whose store can't be opened is out of reach for this run. Running restores are checked
 * again just before each delete. `kept` is every row left afterwards.
 */
export async function applyRetention(deps: {
  repo: BackupRepo; storeAt: (location: string) => Promise<BackupStore | null>; projects: ProjectRepo; settings: BackupSettings;
  restores: RestoreJobRepo; clock: () => Date; logger: HbaLogger;
}): Promise<{ deleted: number; kept: number }> {
  const { repo, logger } = deps;
  const [rows, live, schedule, inUse] = await Promise.all([
    repo.listAll(), deps.projects.listReady(), deps.settings.getSchedule(), protectedIds(deps.restores),
  ]);

  const stores = new Map<string, BackupStore | null>();
  for (const location of new Set(rows.map((r) => r.location))) {
    try {
      stores.set(location, await deps.storeAt(location));
    } catch (e) {
      logger.warn(`Retention couldn't open the backup storage ${location}, so its backups are kept: ${reason(e)}`);
      stores.set(location, null);
    }
  }

  const expired = selectExpired(rows, {
    now: deps.clock(),
    reachable: (location) => (stores.get(location) ?? null) !== null,
    retentionDaysByProject: new Map(live.map((p) => [p.id, p.retentionDays])),
    metaRetentionDays: schedule.defaultRetentionDays,
    protectedIds: inUse,
  });

  const byId = new Map(rows.map((r) => [r.id, r]));
  let deleted = 0;
  for (const id of expired) {
    const row = byId.get(id)!;
    // A restore accepted since the list was read.
    if ((await protectedIds(deps.restores)).has(id)) continue;
    try {
      await stores.get(row.location)!.delete(row.storageKey);
    } catch (e) {
      if (!(e instanceof StorageError && e.kind === 'not_found')) {
        logger.warn(`Retention kept backup ${id} for now: couldn't delete ${row.storageKey}: ${reason(e)}`);
        continue;
      }
    }
    await repo.delete(id);
    deleted++;
  }
  if (deleted > 0) logger.info(`Retention deleted ${deleted} expired backup(s)`);
  return { deleted, kept: rows.length - deleted };
}
