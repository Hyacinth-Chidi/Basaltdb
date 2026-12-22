import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { BackupKind, NightlySummary, ProjectSummary } from '@basalt/shared';
import { describe, expect, it } from 'vitest';
import { formatTook, formatWhen, kindLabel, lastBackupCell, nightlyCard, restoreNamePreview } from './backups';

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
