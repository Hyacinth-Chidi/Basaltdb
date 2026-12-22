import type { BackupKind, NightlySummary, ProjectSummary } from '@basalt/shared';

const KIND_LABELS: Readonly<Record<BackupKind, string>> = {
  scheduled: 'Nightly',
  manual: 'Manual',
  'pre-restore': 'Before restore',
  'pre-delete': 'Before delete',
  meta: 'Nightly', // shown as "Basalt's own data" where the project column is
};

/** The kind column's text. */
export function kindLabel(k: BackupKind): string {
  return KIND_LABELS[k];
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const pad = (n: number): string => String(n).padStart(2, '0');
const clock = (d: Date): string => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const startOfDay = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
/** Calendar days from `now` to `d` in local time: 0 today, -1 yesterday, 1 tomorrow. */
function dayDiff(d: Date, now: Date): number {
  return Math.round((startOfDay(d) - startOfDay(now)) / 86_400_000);
}

/** A moment in local time: "Today, 03:00", "Yesterday, 03:30", "Dec 19, 16:42", "Dec 19 2025, 16:42" (another year). */
export function formatWhen(iso: string, now: Date): string {
  const d = new Date(iso);
  const diff = dayDiff(d, now);
  if (diff === 0) return `Today, ${clock(d)}`;
  if (diff === -1) return `Yesterday, ${clock(d)}`;
  const year = d.getFullYear() === now.getFullYear() ? '' : ` ${d.getFullYear()}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}${year}, ${clock(d)}`;
}

/** How long a backup took: "0:42", "12:05", "1:02:10". Still running: "0:18 so far". */
export function formatTook(startIso: string, endIso: string | null, now: Date): string {
  const end = endIso === null ? now.getTime() : new Date(endIso).getTime();
  const total = Math.max(0, Math.floor((end - new Date(startIso).getTime()) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const text = h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
  return endIso === null ? `${text} so far` : text;
}

export type Tone = 'ok' | 'bad' | 'muted';

/** "Tonight 03:00" for the coming night slot, "Tomorrow 14:00" / "Today 14:00" for other times, else a date. */
function formatNext(iso: string, now: Date): string {
  const d = new Date(iso);
  const diff = dayDiff(d, now);
  if (diff === 0 || diff === 1) {
    const night = d.getHours() < 5 || d.getHours() >= 18;
    return `${night ? 'Tonight' : diff === 0 ? 'Today' : 'Tomorrow'} ${clock(d)}`;
  }
  return formatWhen(iso, now).replace(', ', ' ');
}

/** The Projects table's "Last backup" cell. A failure always shows; then Off; then the last good run; then what's coming. */
export function lastBackupCell(s: ProjectSummary, now: Date): { text: string; tone: Tone } {
  const last = s.lastBackup;
  if (last?.status === 'failed') return { text: '✕ Failed', tone: 'bad' };
  // No next run: the project's switch is off, or the server's nightly backups are.
  if (!s.backupsEnabled || s.nextBackupAt === null) return { text: 'Off', tone: 'muted' };
  if (last?.status === 'succeeded') return { text: `✓ ${formatWhen(last.at, now).replace(', ', ' ')}`, tone: 'ok' };
  if (last?.status === 'running') return { text: 'Running…', tone: 'muted' };
  return { text: formatNext(s.nextBackupAt, now), tone: 'muted' };
}

/** The Projects page's "Last night's backups" card. */
export function nightlyCard(n: NightlySummary): { value: string; tone: Tone; note: string | null } {
  const notes: string[] = [];
  if (n.firstBackupTonight.length === 1) notes.push(`${n.firstBackupTonight[0]}’s first backup runs tonight`);
  else if (n.firstBackupTonight.length > 1) notes.push(`${n.firstBackupTonight.length} projects’ first backups run tonight`);
  if (n.metaOk === false) notes.push('Basalt’s own backup failed');
  if (n.storage === 'vps') notes.push('Saved on this VPS only');
  const note = notes.length === 0 ? null : notes.join(' · ');

  if (!n.nightlyEnabled) return { value: 'Off', tone: 'muted', note: n.storage === 'vps' ? 'Saved on this VPS only' : null };
  if (n.slot === null) return { value: 'Not yet', tone: 'muted', note };
  const value = `${n.projectsOk} / ${n.projectsTotal} succeeded`;
  return { value, tone: n.projectsOk < n.projectsTotal || n.metaOk === false ? 'bad' : 'ok', note };
}

const RESTORE_SUFFIX_ROOM = 40;

/**
 * The name a restore-into-new project gets: `<base>-restore-<yyyymmdd>-<hhmm>`, the timestamp being the backup's
 * start in local time. The base is cut so the whole name fits 40 characters, with no trailing hyphen.
 * Same rule as the server's `restoreProjectName` (they share `shared/fixtures/restore-names.json`).
 */
export function restoreNamePreview(base: string, startedAtIso: string): string {
  const d = new Date(startedAtIso);
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  const suffix = `-restore-${stamp}`;
  const room = RESTORE_SUFFIX_ROOM - suffix.length;
  return `${base.slice(0, room).replace(/-+$/, '')}${suffix}`;
}
