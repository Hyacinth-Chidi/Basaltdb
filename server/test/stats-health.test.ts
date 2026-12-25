import { describe, expect, it } from 'vitest';
import type { BackupStatus } from '@basalt/shared';
import type pg from 'pg';
import { backupHealth, projectHealth, timeboxedOnPool, type BackupHealth } from '../src/projects/stats.js';

const HOUR = 3_600_000;
const NOW = new Date('2026-12-22T12:00:00Z');
const ago = (hours: number): Date => new Date(NOW.getTime() - hours * HOUR);
const disk = { diskTotalBytes: 100, diskUsedBytes: 10 };
const fine: BackupHealth = { lastAttemptFailed: false, noGoodBackupFor48h: false };

/** A project created `ageHours` ago, with nightly backups on unless said otherwise. */
const facts = (o: { ageHours?: number; nightlyOn?: boolean; lastAttempt?: BackupStatus | null; lastGoodHoursAgo?: number | null } = {}) =>
  backupHealth({
    now: NOW, createdAt: ago(o.ageHours ?? 24 * 30), nightlyOn: o.nightlyOn ?? true,
    lastAttempt: o.lastAttempt === undefined ? 'succeeded' : o.lastAttempt,
    lastGoodAt: o.lastGoodHoursAgo === undefined ? ago(20) : o.lastGoodHoursAgo === null ? null : ago(o.lastGoodHoursAgo),
  });

describe('backup-aware health', () => {
  it('health is warning after a failed nightly backup', () => {
    const failed = facts({ lastAttempt: 'failed', lastGoodHoursAgo: 25 });
    expect(failed).toEqual({ lastAttemptFailed: true, noGoodBackupFor48h: false });
    expect(projectHealth(10, 40, 'online', disk, failed)).toBe('warning');
    // A failed latest attempt counts even while the nightly backups are off (it was a manual one).
    expect(facts({ lastAttempt: 'failed', nightlyOn: false }).lastAttemptFailed).toBe(true);
    // The latest attempt decides: a failure followed by a good backup, or one still running, is no warning.
    expect(projectHealth(10, 40, 'online', disk, facts({ lastAttempt: 'succeeded' }))).toBe('healthy');
    expect(projectHealth(10, 40, 'online', disk, facts({ lastAttempt: 'running' }))).toBe('healthy');
    // Unreachable still wins.
    expect(projectHealth(10, 40, 'offline', disk, failed)).toBe('unreachable');
    expect(projectHealth(null, 40, 'online', disk, failed)).toBe('unreachable');
  });

  it('warning when there has been no good backup for 48 hours', () => {
    const stale = facts({ lastGoodHoursAgo: 49 });
    expect(stale).toEqual({ lastAttemptFailed: false, noGoodBackupFor48h: true });
    expect(projectHealth(10, 40, 'online', disk, stale)).toBe('warning');
    expect(facts({ lastAttempt: null, lastGoodHoursAgo: null })).toEqual({ lastAttemptFailed: false, noGoodBackupFor48h: true });
    expect(facts({ lastGoodHoursAgo: 47 })).toEqual(fine);
    expect(projectHealth(10, 40, 'disabled', disk, stale)).toBe('unreachable');
  });

  it('healthy for a project younger than 48 hours with no backup yet', () => {
    expect(facts({ ageHours: 47, lastAttempt: null, lastGoodHoursAgo: null })).toEqual(fine);
    expect(projectHealth(10, 40, 'online', disk, facts({ ageHours: 47, lastAttempt: null, lastGoodHoursAgo: null }))).toBe('healthy');
    // Once it is 48 hours old, it needs one.
    expect(facts({ ageHours: 49, lastAttempt: null, lastGoodHoursAgo: null }).noGoodBackupFor48h).toBe(true);
  });

  it("no 48-hour warning while the project's or the server's nightly backups are off", () => {
    // nightlyOn is the project's switch and the server's together.
    expect(facts({ nightlyOn: false, lastAttempt: null, lastGoodHoursAgo: null })).toEqual(fine);
    expect(facts({ nightlyOn: false, lastGoodHoursAgo: 24 * 20 })).toEqual(fine);
    expect(projectHealth(10, 40, 'online', disk, facts({ nightlyOn: false, lastGoodHoursAgo: 24 * 20 }))).toBe('healthy');
  });

  it('the other warnings still apply with good backups', () => {
    expect(projectHealth(33, 40, 'online', disk, fine)).toBe('warning');
    expect(projectHealth(1, 40, 'online', { diskTotalBytes: 100, diskUsedBytes: 86 }, fine)).toBe('warning');
    expect(projectHealth(1, 40, 'online', disk, fine)).toBe('healthy');
  });
});

describe('timeboxedOnPool', () => {
  it('gives up on a server that never answers, and closes that connection', async () => {
    const released: unknown[] = [];
    const client = { query: () => new Promise(() => {}), release: (e?: Error) => void released.push(e?.message) };
    const pool = { connect: async () => client } as unknown as pg.Pool;
    await expect(timeboxedOnPool(pool, async () => 1, 50)).rejects.toThrow('no answer within 0.05 s');
    expect(released).toEqual(['no answer within 0.05 s']);
  });
});
