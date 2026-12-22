import { describe, expect, it } from 'vitest';
import type { BackupKind, BackupStatus } from '@basalt/shared';
import type { BackupRepo, RestoreJobRepo } from '../src/backups/repo.js';
import { applyRetention, selectExpired, type RetentionRow } from '../src/backups/retention.js';
import type { BackupSettings } from '../src/backups/settings.js';
import { StorageError, type BackupStore } from '../src/backups/store.js';
import type { ProjectRepo } from '../src/projects/repo.js';

const DAY = 86_400_000;
const NOW = new Date('2026-12-22T03:00:00Z');
const CLOUD = 's3|https://acc.r2.cloudflarestorage.com|backups|';
const OLD_CLOUD = 's3|https://old.example.com|backups|';
const PROJECT = 7;

let nextId = 1;
/** A backup row `daysAgo` days old (project PROJECT, succeeded, local, nightly unless given). */
function row(daysAgo: number, o: Partial<RetentionRow> & { status?: BackupStatus; kind?: BackupKind } = {}): RetentionRow {
  return {
    id: nextId++, projectId: PROJECT, status: 'succeeded', startedAt: new Date(NOW.getTime() - daysAgo * DAY),
    location: 'local', expiresAt: null, kind: 'scheduled', ...o,
  };
}

const base = {
  now: NOW,
  reachable: (location: string) => location === 'local' || location === CLOUD,
  retentionDaysByProject: new Map([[PROJECT, 14]]),
  metaRetentionDays: 14,
  protectedIds: new Set<number>(),
};

const ids = (rows: RetentionRow[]): number[] => rows.map((r) => r.id).sort((a, b) => a - b);

describe('selectExpired', () => {
  it('keeps the newest 3 succeeded even when all are older than retention', () => {
    const rows = [row(40), row(30), row(20), row(50), row(60, { kind: 'manual' })];
    const [d40, d30, d20, d50, d60] = rows;
    expect(selectExpired(rows, base)).toEqual(ids([d50!, d60!]));
    expect(selectExpired(rows, base)).not.toContain(d40!.id);
    expect(selectExpired(rows, base)).not.toContain(d30!.id);
    expect(selectExpired(rows, base)).not.toContain(d20!.id);
  });

  it('counts succeeded backups of any kind toward the newest 3, and failed ones never', () => {
    const keep = [row(20, { kind: 'pre-delete' }), row(21, { kind: 'pre-restore' }), row(22, { kind: 'manual' })];
    const failedNewer = row(15, { status: 'failed' });
    const nightly = row(23);
    expect(selectExpired([...keep, failedNewer, nightly], base)).toEqual(ids([failedNewer, nightly]));
  });

  it('deletes failed rows older than retention', () => {
    const good = [row(1), row(2), row(3)];
    const oldFailed = row(15, { status: 'failed' });
    const youngFailed = row(13, { status: 'failed' });
    const oldGood = row(16);
    expect(selectExpired([...good, oldFailed, youngFailed, oldGood], base)).toEqual(ids([oldFailed, oldGood]));
  });

  it('never deletes running rows', () => {
    const good = [row(1), row(2), row(3)];
    const stuck = row(90, { status: 'running' });
    expect(selectExpired([...good, stuck], base)).toEqual([]);
  });

  it('never deletes rows in a previous cloud location', () => {
    const good = [row(1, { location: CLOUD }), row(2, { location: CLOUD }), row(3, { location: CLOUD })];
    const previous = [row(30, { location: OLD_CLOUD }), row(40, { location: OLD_CLOUD, status: 'failed' })];
    const orphan = row(400, { location: OLD_CLOUD, projectId: null, expiresAt: new Date(NOW.getTime() - 300 * DAY) });
    expect(selectExpired([...good, ...previous, orphan], base)).toEqual([]);
  });

  it('still expires local rows after a switch to the cloud', () => {
    const cloud = [row(1, { location: CLOUD }), row(2, { location: CLOUD }), row(3, { location: CLOUD })];
    const local = [row(20), row(25, { status: 'failed' }), row(10)];
    expect(selectExpired([...cloud, ...local], base)).toEqual(ids([local[0]!, local[1]!]));
  });

  it('the newest 3 count even when they are in a previous location, and are still never deleted there', () => {
    const previous = [row(20, { location: OLD_CLOUD }), row(21, { location: OLD_CLOUD }), row(22, { location: OLD_CLOUD })];
    const olderLocal = row(23);
    const olderPrevious = row(24, { location: OLD_CLOUD });
    expect(selectExpired([...previous, olderLocal, olderPrevious], base)).toEqual([olderLocal.id]);
  });

  it('never deletes protected (restore in progress) rows', () => {
    const good = [row(1), row(2), row(3)];
    const restoring = row(30);
    const orphanRestoring = row(60, { projectId: null, expiresAt: new Date(NOW.getTime() - DAY) });
    const other = row(31);
    const o = { ...base, protectedIds: new Set([restoring.id, orphanRestoring.id]) };
    expect(selectExpired([...good, restoring, orphanRestoring, other], o)).toEqual([other.id]);
  });

  it('orphaned rows go only after expires_at', () => {
    const due = row(100, { projectId: null, expiresAt: new Date(NOW.getTime() - 1) });
    const dueNow = row(100, { projectId: null, expiresAt: NOW });
    const notYet = row(100, { projectId: null, expiresAt: new Date(NOW.getTime() + 60_000) });
    const failedNotYet = row(100, { projectId: null, status: 'failed', expiresAt: new Date(NOW.getTime() + DAY) });
    const noExpiry = row(400, { projectId: null, expiresAt: null });
    // An orphan has no keep-3: all of them go once expired.
    expect(selectExpired([due, dueNow, notYet, failedNotYet, noExpiry], base)).toEqual(ids([due, dueNow]));
  });

  it('meta rows use the meta retention with keep-3', () => {
    const meta = (daysAgo: number, o: Partial<RetentionRow> = {}) => row(daysAgo, { kind: 'meta', projectId: null, ...o });
    const newest = [meta(8), meta(9), meta(10)];
    const failedOld = meta(7.5, { status: 'failed' });
    const failedYoung = meta(2, { status: 'failed' });
    const older = meta(11);
    const oldest = meta(40);
    const o = { ...base, metaRetentionDays: 7 };
    expect(selectExpired([...newest, failedOld, failedYoung, older, oldest], o)).toEqual(ids([failedOld, older, oldest]));
    // The meta retention isn't a project's: a 30-day project retention keeps its 20-day-old rows.
    const project = [row(1), row(2), row(3), row(20)];
    expect(selectExpired(project, { ...o, retentionDaysByProject: new Map([[PROJECT, 30]]) })).toEqual([]);
  });

  it("uses each project's own retention", () => {
    const a = [1, 2, 3, 6].map((d) => row(d, { projectId: 1 }));
    const b = [1, 2, 3, 6].map((d) => row(d, { projectId: 2 }));
    const o = { ...base, retentionDaysByProject: new Map([[1, 5], [2, 7]]) };
    expect(selectExpired([...a, ...b], o)).toEqual([a[3]!.id]);
  });

  it('a retention that is not a whole number of days of at least 1 deletes nothing', () => {
    const rows = [1, 2, 3, 40].map((d) => row(d));
    for (const days of [0, -1, Number.NaN, 2.5]) {
      expect(selectExpired(rows, { ...base, retentionDaysByProject: new Map([[PROJECT, days]]) })).toEqual([]);
    }
    const meta = [1, 2, 3, 40].map((d) => row(d, { kind: 'meta', projectId: null }));
    expect(selectExpired(meta, { ...base, metaRetentionDays: 0 })).toEqual([]);
  });

  it("keeps the rows of a project that isn't live (being created or deleted)", () => {
    const rows = [row(1, { projectId: 99 }), row(30, { projectId: 99 }), row(40, { projectId: 99, status: 'failed' })];
    expect(selectExpired(rows, base)).toEqual([]);
  });
});

describe('applyRetention', () => {
  /** One expired failed row in the current cloud location; the store's delete fails with `error`. */
  async function runWith(error: StorageError) {
    const row = {
      id: 41, projectId: PROJECT, projectName: 'shop', dbName: 'shop', roleName: 'shop', majorVersion: 18, kind: 'scheduled' as const,
      status: 'failed' as const, location: CLOUD, storageKey: 'projects/shop/x-scheduled-41.dump', sizeBytes: null, sha256: null,
      error: 'boom', attempt: 1, startedAt: new Date(NOW.getTime() - 30 * DAY), finishedAt: null, expiresAt: null,
    };
    const deletedRows: number[] = [];
    const warnings: string[] = [];
    const store = { location: () => CLOUD, delete: async () => { throw error; } } as unknown as BackupStore;
    const result = await applyRetention({
      repo: { listAll: async () => [row], delete: async (id: number) => { deletedRows.push(id); } } as unknown as BackupRepo,
      storeAt: async (l) => (l === CLOUD ? store : null),
      projects: { listReady: async () => [{ id: PROJECT, retentionDays: 14 }] } as unknown as ProjectRepo,
      settings: { getSchedule: async () => ({ enabled: true, time: '03:00', defaultRetentionDays: 14 }) } as unknown as BackupSettings,
      restores: { listRunning: async () => [] } as unknown as RestoreJobRepo,
      clock: () => NOW,
      logger: { info: () => {}, warn: (m) => warnings.push(m), error: (m) => warnings.push(m) },
    });
    return { result, deletedRows, warnings };
  }

  it('a store whose delete throws a storage error other than not_found keeps the row, logged', async () => {
    // A missing bucket (the storage is misconfigured or gone) is such an error.
    const { result, deletedRows, warnings } = await runWith(new StorageError('other', "bucket backups doesn't exist"));
    expect(result).toEqual({ deleted: 0, kept: 1 });
    expect(deletedRows).toEqual([]);
    expect(warnings).toEqual([expect.stringMatching(/kept backup 41.*bucket backups doesn't exist/)]);
  });

  it('only a missing object (not_found) counts as already gone', async () => {
    const { result, deletedRows } = await runWith(new StorageError('not_found', 'projects/shop/x-scheduled-41.dump was not found in bucket backups'));
    expect(result).toEqual({ deleted: 1, kept: 0 });
    expect(deletedRows).toEqual([41]);
  });
});
