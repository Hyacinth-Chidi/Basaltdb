import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { BackupKind, BackupStorageRequest, BackupStorageView, BackupView, NightlySummary, RestoreJobView, ProjectSummary, ServerView } from '@basalt/shared';
import { describe, expect, it } from 'vitest';
import { deleteDialogMode, storageFormState, formatTook, formatWhen, kindLabel, lastBackupCell, nightlyCard, restoreChoices, restoreSteps, trackedJobId, untouched, restoreNamePreview, restoreDiskNeed } from './backups';

// Local-time ISO strings (no zone), so the tests don't depend on the machine's zone.
const NOW = new Date('2026-12-22T10:00:00');

describe('kindLabel', () => {
  it('names every kind', () => {
    const labels: Record<BackupKind, string> = {
      scheduled: 'Nightly',
      manual: 'Manual',
      'pre-restore': 'Before restore',
      'pre-delete': 'Before delete',
      meta: 'Nightly',
    };
    for (const [kind, label] of Object.entries(labels)) expect(kindLabel(kind as BackupKind)).toBe(label);
  });
});

describe('formatWhen', () => {
  it('says Today and Yesterday with the time', () => {
    expect(formatWhen('2026-12-22T03:00:00', NOW)).toBe('Today, 03:00');
    expect(formatWhen('2026-12-21T03:30:00', NOW)).toBe('Yesterday, 03:30');
  });
  it('gives a date earlier this year', () => {
    expect(formatWhen('2026-12-19T16:42:00', NOW)).toBe('Dec 19, 16:42');
  });
  it('adds the year for another year', () => {
    expect(formatWhen('2025-12-19T16:42:00', NOW)).toBe('Dec 19 2025, 16:42');
  });
});

describe('formatTook', () => {
  it('shows minutes:seconds, then hours', () => {
    expect(formatTook('2026-12-22T03:00:00', '2026-12-22T03:00:42', NOW)).toBe('0:42');
    expect(formatTook('2026-12-22T03:00:00', '2026-12-22T03:12:05', NOW)).toBe('12:05');
    expect(formatTook('2026-12-22T03:00:00', '2026-12-22T04:02:10', NOW)).toBe('1:02:10');
  });
  it('shows how long a running backup has taken so far', () => {
    expect(formatTook('2026-12-22T09:59:42', null, NOW)).toBe('0:18 so far');
  });
});

function summary(over: Partial<ProjectSummary>): ProjectSummary {
  return { name: 'shop', backupsEnabled: true, lastBackup: null, nextBackupAt: '2026-12-23T03:00:00', ...over } as ProjectSummary;
}

describe('lastBackupCell', () => {
  it('shows a good backup with its day and time', () => {
    expect(lastBackupCell(summary({ lastBackup: { at: '2026-12-22T03:00:00', status: 'succeeded' } }), NOW)).toEqual({ text: '✓ Today 03:00', tone: 'ok' });
    expect(lastBackupCell(summary({ lastBackup: { at: '2026-12-21T03:00:00', status: 'succeeded' } }), NOW)).toEqual({ text: '✓ Yesterday 03:00', tone: 'ok' });
  });
  it('shows a failure', () => {
    expect(lastBackupCell(summary({ lastBackup: { at: '2026-12-22T03:00:00', status: 'failed' } }), NOW)).toEqual({ text: '✕ Failed', tone: 'bad' });
  });
  it('shows tonight for a project that has not run yet', () => {
    expect(lastBackupCell(summary({ nextBackupAt: '2026-12-22T03:00:00' }), new Date('2026-12-21T22:00:00'))).toEqual({ text: 'Tonight 03:00', tone: 'muted' });
  });
  it('shows Off when the project’s or the server’s nightly backups are off', () => {
    expect(lastBackupCell(summary({ backupsEnabled: false, nextBackupAt: null }), NOW)).toEqual({ text: 'Off', tone: 'muted' });
    expect(lastBackupCell(summary({ nextBackupAt: null }), NOW)).toEqual({ text: 'Off', tone: 'muted' });
  });
});

function nightly(over: Partial<NightlySummary>): NightlySummary {
  return {
    slot: '2026-12-22T03:00:00', projectsTotal: 4, projectsOk: 4, metaOk: true, manifestOk: true,
    manifestAt: null, nextRunAt: null, firstBackupTonight: [], storage: 'cloud', nightlyEnabled: true, ...over,
  };
}

describe('nightlyCard', () => {
  it('is ok when every project succeeded', () => {
    expect(nightlyCard(nightly({}))).toEqual({ value: '4 / 4 succeeded', tone: 'ok', note: null });
  });
  it('is bad when some failed', () => {
    expect(nightlyCard(nightly({ projectsOk: 3 }))).toEqual({ value: '3 / 4 succeeded', tone: 'bad', note: null });
  });
  it('is muted when nothing has run yet, naming projects waiting for their first backup', () => {
    expect(nightlyCard(nightly({ slot: null, firstBackupTonight: ['invoice-app'] }))).toEqual({
      value: 'Not yet', tone: 'muted', note: 'invoice-app’s first backup runs tonight',
    });
  });
  it('says Off when nightly backups are off', () => {
    expect(nightlyCard(nightly({ nightlyEnabled: false }))).toEqual({ value: 'Off', tone: 'muted', note: null });
  });
  it('notes that backups only live on this VPS', () => {
    expect(nightlyCard(nightly({ storage: 'vps' })).note).toBe('Saved on this VPS only');
  });
});

describe('restoreNamePreview', () => {
  const rows = JSON.parse(readFileSync(fileURLToPath(new URL('../../../shared/fixtures/restore-names.json', import.meta.url)), 'utf8')) as Array<{
    base: string; startedAt: string; expected: string;
  }>;
  it('has fixture rows', () => expect(rows.length).toBeGreaterThan(0));
  for (const row of rows) {
    it(`${row.base} → ${row.expected}`, () => {
      expect(restoreNamePreview(row.base, row.startedAt)).toBe(row.expected);
    });
  }
});

describe('restoreNamePreview in the server time zone', () => {
  it('formats the instant in the given zone, not the browser\'s', () => {
    expect(restoreNamePreview('shop-api', '2026-12-22T02:00:00Z', 'Europe/Berlin')).toBe('shop-api-restore-20261222-0300');
    expect(restoreNamePreview('shop-api', '2026-12-22T02:00:00Z', 'UTC')).toBe('shop-api-restore-20261222-0200');
    expect(restoreNamePreview('shop-api', '2026-12-22T02:00:00Z', 'America/Los_Angeles')).toBe('shop-api-restore-20261221-1800');
  });
  it('rolls the date over and shows midnight as 0000', () => {
    expect(restoreNamePreview('shop', '2026-12-31T23:30:00Z', 'Asia/Tokyo')).toBe('shop-restore-20270101-0830');
    expect(restoreNamePreview('shop', '2026-12-22T00:05:00Z', 'UTC')).toBe('shop-restore-20261222-0005');
  });
  it('still cuts the base to 40 characters', () => {
    expect(restoreNamePreview('inventory-service-api', '2026-06-30T12:05:00Z', 'Europe/Berlin')).toBe('inventory-service-restore-20260630-1405');
  });
});

describe('restoreChoices', () => {
  const backup = (over: Partial<BackupView> = {}): BackupView => ({
    id: 1, projectName: 'shop-api', projectDeleted: false, majorVersion: 17, kind: 'scheduled', status: 'succeeded',
    startedAt: '2026-12-22T03:00:00', finishedAt: '2026-12-22T03:01:00', sizeBytes: 1, dbSizeBytes: null, error: null, attempt: 1,
    expiresAt: null, storage: 'vps', restorable: true, downloadable: true, ...over,
  });
  const server = (majorVersion: number, over: Partial<ServerView> = {}): ServerView => ({
    id: majorVersion, name: `pg${majorVersion}`, kind: 'managed', majorVersion, isPrimary: false, host: 'h', port: 5432,
    status: 'online', statusDetail: null, versionString: null, uptimeSeconds: null, connections: null, maxConnections: null,
    sharedBuffers: null, lastCheckedAt: null, projectCount: 0, publishedPort: null, ...over,
  });

  it('lists online managed servers at or above the backup major, ascending', () => {
    const r = restoreChoices(backup(), [server(18), server(15), server(17), server(16)]);
    expect(r.majors).toEqual([17, 18]);
  });
  it('skips offline, disabled and connected servers', () => {
    const r = restoreChoices(backup(), [server(17, { status: 'offline' }), server(18, { kind: 'connected' }), server(19, { status: 'disabled' }), server(20)]);
    expect(r.majors).toEqual([20]);
  });
  it('defaults to the backup major when it is available', () => {
    expect(restoreChoices(backup(), [server(18), server(17)]).defaultMajor).toBe(17);
  });
  it('defaults to the first newer major when the backup major is gone', () => {
    expect(restoreChoices(backup({ majorVersion: 16 }), [server(18), server(17)]).defaultMajor).toBe(17);
  });
  it('has no default when no server qualifies', () => {
    const r = restoreChoices(backup({ majorVersion: 18 }), [server(16), server(17)]);
    expect(r).toMatchObject({ majors: [], defaultMajor: null });
  });
  it('allows replace unless the project was deleted', () => {
    expect(restoreChoices(backup(), []).replaceAllowed).toBe(true);
    expect(restoreChoices(backup({ projectDeleted: true }), []).replaceAllowed).toBe(false);
  });
});

describe('restoreSteps', () => {
  const states = (mode: 'new' | 'replace', step: Parameters<typeof restoreSteps>[1], status: Parameters<typeof restoreSteps>[2]) =>
    restoreSteps(mode, step, status).map((s) => s.state);

  it('replace has three steps: load, back up (apps paused), swap', () => {
    expect(restoreSteps('replace', 'starting', 'running').map((s) => s.label)).toEqual([
      'Load the backup into a fresh copy', 'Back up the project as it is now', 'Swap it in',
    ]);
  });
  it('marks done, running and pending along the way', () => {
    expect(states('replace', 'creating', 'running')).toEqual(['running', 'pending', 'pending']);
    expect(states('replace', 'loading', 'running')).toEqual(['running', 'pending', 'pending']);
    expect(states('replace', 'checking', 'running')).toEqual(['running', 'pending', 'pending']);
    expect(states('replace', 'pre-backup', 'running')).toEqual(['done', 'running', 'pending']);
    expect(states('replace', 'swapping', 'running')).toEqual(['done', 'done', 'running']);
  });
  it('is all done on success', () => {
    expect(states('replace', 'done', 'succeeded')).toEqual(['done', 'done', 'done']);
    expect(states('new', 'done', 'succeeded')).toEqual(['done', 'done']);
  });
  it('marks the step that failed', () => {
    expect(states('replace', 'loading', 'failed')).toEqual(['failed', 'pending', 'pending']);
    expect(states('replace', 'pre-backup', 'failed')).toEqual(['done', 'failed', 'pending']);
    expect(states('replace', 'swapping', 'failed')).toEqual(['done', 'done', 'failed']);
  });
  it('new has two steps: create and load', () => {
    expect(states('new', 'creating', 'running')).toEqual(['running', 'pending']);
    expect(states('new', 'loading', 'running')).toEqual(['done', 'running']);
    expect(states('new', 'checking', 'running')).toEqual(['done', 'running']);
  });
});

describe('trackedJobId and untouched', () => {
  const job = (over: Partial<RestoreJobView> = {}): RestoreJobView => ({
    id: 5, mode: 'replace', status: 'running', step: 'loading', targetName: 'shop', error: null,
    startedAt: '2026-12-22T03:00:00Z', finishedAt: null, preBackupId: null, ...over,
  });
  it('follows the job started here first', () => {
    expect(trackedJobId(job({ id: 7 }), { activeRestore: job({ id: 5 }) })).toBe(7);
  });
  it('else the one the server reports as running', () => {
    expect(trackedJobId(null, { activeRestore: job({ id: 5 }) })).toBe(5);
  });
  it('else none', () => {
    expect(trackedJobId(null, { activeRestore: null })).toBeNull();
    expect(trackedJobId(null, undefined)).toBeNull();
  });
  it('a replace that failed before the swap left the database untouched', () => {
    expect(untouched(job({ status: 'failed', step: 'loading' }))).toBe(true);
    expect(untouched(job({ status: 'failed', step: 'pre-backup' }))).toBe(true);
  });
  it('but not once swapping began, nor for running, succeeded or new jobs', () => {
    expect(untouched(job({ status: 'failed', step: 'swapping' }))).toBe(false);
    expect(untouched(job({ status: 'running' }))).toBe(false);
    expect(untouched(job({ status: 'succeeded', step: 'done' }))).toBe(false);
    expect(untouched(job({ mode: 'new', status: 'failed', step: 'loading' }))).toBe(false);
  });
});

// ---- Settings → Backups --------------------------------------------------------------------------------------
const ACCOUNT = '8f2c41d0e9b3a7c5d6e1f2a3b4c5d6e7';
const LOCAL_INFO = { path: '/var/lib/basalt/backups', freeBytes: 1, totalBytes: 2, backupBytes: 0 };
const localView: BackupStorageView = { mode: 'local', remote: null, local: LOCAL_INFO };
const r2View = (over: Partial<NonNullable<BackupStorageView['remote']>> = {}, mode: 'r2' | 'local' = 'r2'): BackupStorageView => ({
  mode,
  remote: {
    accountId: ACCOUNT, endpoint: `https://${ACCOUNT}.r2.cloudflarestorage.com`, region: 'auto', bucket: 'basalt-backups', prefix: '',
    accessKeyId: 'AKIA1', secretSet: true, forcePathStyle: true, ...over,
  },
  local: LOCAL_INFO,
});
type R2Req = Extract<BackupStorageRequest, { mode: 'r2' }>;
const r2Draft = (over: Partial<R2Req> = {}): R2Req => ({
  mode: 'r2', accountId: ACCOUNT, bucket: 'basalt-backups', prefix: '', accessKeyId: 'AKIA1', ...over,
});
const s3Draft = (over: Partial<Extract<BackupStorageRequest, { mode: 's3' }>> = {}): BackupStorageRequest => ({
  mode: 's3', endpoint: 'https://s3.example.com', region: 'eu-1', bucket: 'b', prefix: '', accessKeyId: 'K', secretAccessKey: 'S', forcePathStyle: true, ...over,
});

describe('storageFormState', () => {
  it('never offers Save or Test for local, and Save only when switching back from cloud', () => {
    const same = storageFormState(localView, { mode: 'local' });
    expect(same).toEqual({ secretRequired: false, canSave: false, canTest: false, endpointPreview: null });
    const back = storageFormState(r2View(), { mode: 'local' });
    expect(back.canSave).toBe(true);
    expect(back.canTest).toBe(false);
  });

  it('requires the secret on the first cloud save, and accepts it once typed', () => {
    const draft = r2Draft({ accessKeyId: 'K' });
    expect(storageFormState(localView, draft)).toMatchObject({ secretRequired: true, canSave: false, canTest: false });
    expect(storageFormState(localView, { ...draft, secretAccessKey: 'shh' })).toMatchObject({ secretRequired: true, canSave: true, canTest: true });
    expect(storageFormState(localView, { ...draft, secretAccessKey: '' }).canSave).toBe(false);
  });

  it('reuses the saved secret only while the account/endpoint and access key id are unchanged (Ruling R2)', () => {
    const view = r2View();
    expect(storageFormState(view, r2Draft()).secretRequired).toBe(false);
    expect(storageFormState(view, r2Draft({ bucket: 'other' })).secretRequired).toBe(false);
    expect(storageFormState(view, r2Draft({ accessKeyId: 'AKIA2' }))).toMatchObject({ secretRequired: true, canSave: false, canTest: false });
    expect(storageFormState(view, r2Draft({ accountId: 'a'.repeat(32) })).secretRequired).toBe(true);
    expect(storageFormState(view, r2Draft({ accessKeyId: 'AKIA2', secretAccessKey: 'new' }))).toMatchObject({ canSave: true, canTest: true });
    // A saved s3 endpoint equal to the typed one keeps the secret too.
    const s3View = r2View({ accountId: null, endpoint: 'https://s3.example.com', accessKeyId: 'K', region: 'eu-1', bucket: 'b' }, 'local');
    s3View.mode = 's3';
    expect(storageFormState(s3View, s3Draft({ secretAccessKey: undefined })).secretRequired).toBe(false);
    expect(storageFormState(s3View, s3Draft({ endpoint: 'https://other.example.com', secretAccessKey: undefined })).secretRequired).toBe(true);
  });

  it('requires a saved secret to exist', () => {
    expect(storageFormState(r2View({ secretSet: false }), r2Draft()).secretRequired).toBe(true);
  });

  it('checks the R2 account id (32 lowercase hex) and derives the endpoint', () => {
    expect(storageFormState(localView, r2Draft({ secretAccessKey: 's' })).endpointPreview).toBe(`https://${ACCOUNT}.r2.cloudflarestorage.com`);
    for (const bad of ['', 'ABCDEF0123456789abcdef0123456789', ACCOUNT.slice(1), `${ACCOUNT}0`, `${ACCOUNT.slice(1)}g`]) {
      const st = storageFormState(localView, r2Draft({ accountId: bad, secretAccessKey: 's' }));
      expect(st).toMatchObject({ canSave: false, canTest: false, endpointPreview: null });
    }
  });

  it('needs bucket and access key id; the folder is optional', () => {
    const base = { secretAccessKey: 's' };
    expect(storageFormState(localView, r2Draft({ ...base, bucket: ' ' })).canSave).toBe(false);
    expect(storageFormState(localView, r2Draft({ ...base, accessKeyId: '' })).canTest).toBe(false);
    expect(storageFormState(localView, r2Draft({ ...base, prefix: '' })).canSave).toBe(true);
  });

  it('S3 needs an http(s) endpoint, a region and previews the typed endpoint', () => {
    expect(storageFormState(localView, s3Draft())).toMatchObject({ canSave: true, canTest: true, endpointPreview: 'https://s3.example.com' });
    expect(storageFormState(localView, s3Draft({ endpoint: 'http://minio:9000' })).canSave).toBe(true);
    for (const endpoint of ['', 'ftp://x.example.com', 's3.example.com', 'https://']) {
      expect(storageFormState(localView, s3Draft({ endpoint })).canSave).toBe(false);
      expect(storageFormState(localView, s3Draft({ endpoint })).canTest).toBe(false);
    }
    expect(storageFormState(localView, s3Draft({ region: '' })).canSave).toBe(false);
  });

  it('Save needs a change from what is saved; Test does not', () => {
    const view = r2View();
    const same = storageFormState(view, r2Draft());
    expect(same).toMatchObject({ canSave: false, canTest: true });
    expect(storageFormState(view, r2Draft({ prefix: 'vps-1/' })).canSave).toBe(true);
    expect(storageFormState(view, r2Draft({ secretAccessKey: 'new secret' })).canSave).toBe(true);
    // Switching the mode counts, even to saved settings that are kept while local.
    expect(storageFormState(r2View({}, 'local'), r2Draft()).canSave).toBe(true);
    expect(storageFormState(view, s3Draft()).canSave).toBe(true);
  });
});

describe('deleteDialogMode', () => {
  it('backs up then deletes until a backup fails', () => {
    expect(deleteDialogMode(null, false)).toBe('backup-then-delete');
    expect(deleteDialogMode('storage_error', false)).toBe('backup-then-delete');
    expect(deleteDialogMode('bad_request', true)).toBe('backup-then-delete');
  });
  it('shows the failure, then the skip once ticked', () => {
    expect(deleteDialogMode('backup_failed', false)).toBe('backup-failed');
    expect(deleteDialogMode('backup_failed', true)).toBe('skip-backup');
  });
});

describe('restoreDiskNeed', () => {
  const MiB = 1024 * 1024;
  it('restoreDiskNeed uses the database size, falls back to the dump size, and is null when both are unknown', () => {
    expect(restoreDiskNeed({ dbSizeBytes: 1000 * MiB, sizeBytes: 100 * MiB })).toBe(1200 * MiB + 256 * MiB);
    expect(restoreDiskNeed({ dbSizeBytes: null, sizeBytes: 100 * MiB })).toBe(120 * MiB + 256 * MiB);
    expect(restoreDiskNeed({ dbSizeBytes: null, sizeBytes: null })).toBeNull();
  });
});
