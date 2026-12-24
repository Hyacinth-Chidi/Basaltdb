import type { BackupKind, BackupStatus, BackupStorageRequest, BackupStorageView, BackupView, NightlySummary, ProjectSummary, RestoreJobView, RestoreStep, ServerView } from '@basalt/shared';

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
export function formatNext(iso: string, now: Date): string {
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
  if (n.metaOk === false) notes.push('Basaltdb’s own backup failed');
  if (n.storage === 'vps') notes.push('Saved on this VPS only');
  const note = notes.length === 0 ? null : notes.join(' · ');

  if (!n.nightlyEnabled) return { value: 'Off', tone: 'muted', note: n.storage === 'vps' ? 'Saved on this VPS only' : null };
  if (n.slot === null) return { value: 'Not yet', tone: 'muted', note };
  const value = `${n.projectsOk} / ${n.projectsTotal} succeeded`;
  return { value, tone: n.projectsOk < n.projectsTotal || n.metaOk === false ? 'bad' : 'ok', note };
}

const RESTORE_SUFFIX_ROOM = 40;

/** The year, month, day, hour and minute of an instant on a wall clock: the browser's, or a named IANA zone's. */
function clockParts(d: Date, timeZone: string | undefined): { y: string; mo: string; d: string; h: string; mi: string } {
  if (timeZone === undefined) {
    return { y: String(d.getFullYear()), mo: pad(d.getMonth() + 1), d: pad(d.getDate()), h: pad(d.getHours()), mi: pad(d.getMinutes()) };
  }
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(d);
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? '';
  return { y: get('year'), mo: get('month'), d: get('day'), h: get('hour'), mi: get('minute') };
}

/**
 * The name a restore-into-new project gets: `<base>-restore-<yyyymmdd>-<hhmm>`, the timestamp being the backup's
 * start in the server's time zone (`BackupSchedule.timeZone`; the browser's zone when none is given).
 * The base is cut so the whole name fits 40 characters, with no trailing hyphen.
 * Same rule as the server's `restoreProjectName` (they share `shared/fixtures/restore-names.json`).
 */
export function restoreNamePreview(base: string, startedAtIso: string, timeZone?: string): string {
  const t = clockParts(new Date(startedAtIso), timeZone);
  const suffix = `-restore-${t.y}${t.mo}${t.d}-${t.h}${t.mi}`;
  const room = RESTORE_SUFFIX_ROOM - suffix.length;
  return `${base.slice(0, room).replace(/-+$/, '')}${suffix}`;
}

/** What the restore dialog offers for one backup: the Postgres majors it can load into, the pre-selected one, and whether "replace" is possible. */
export function restoreChoices(backup: BackupView, servers: ServerView[]): { majors: number[]; defaultMajor: number | null; replaceAllowed: boolean } {
  const majors = [
    ...new Set(servers.filter((s) => s.kind === 'managed' && s.status === 'online' && s.majorVersion >= backup.majorVersion).map((s) => s.majorVersion)),
  ].sort((a, b) => a - b);
  return {
    majors,
    defaultMajor: majors.includes(backup.majorVersion) ? backup.majorVersion : (majors[0] ?? null),
    replaceAllowed: !backup.projectDeleted,
  };
}

const MiB = 1024 * 1024;
/**
 * Free disk a restore needs above the 15% Basalt always keeps free: the database the backup holds × 1.2, plus 256 MiB.
 * Falls back to the dump's size for a backup taken before its database size was recorded.
 */
export function restoreDiskNeed(b: Pick<BackupView, 'dbSizeBytes' | 'sizeBytes'>): number | null {
  const size = b.dbSizeBytes ?? b.sizeBytes;
  return size === null ? null : Math.round(size * 1.2) + 256 * MiB;
}

export type StepState = 'done' | 'running' | 'pending' | 'failed';

/**
 * The restore job's steps as the progress list shows them. Replace: load, back up, swap — the "Before restore"
 * backup is taken last, with the app's connections paused, so it holds every write up to the swap. New: create, load.
 */
export function restoreSteps(mode: 'new' | 'replace', step: RestoreStep, status: BackupStatus): Array<{ label: string; state: StepState }> {
  const labels =
    mode === 'replace'
      ? ['Load the backup into a fresh copy', 'Back up the project as it is now', 'Swap it in']
      : ['Create the new database', 'Load the backup'];
  // Which list position each job step is working on.
  const at: Record<RestoreStep, number> =
    mode === 'replace'
      ? { starting: 0, creating: 0, loading: 0, checking: 0, 'pre-backup': 1, swapping: 2, done: 3 }
      : { starting: 0, 'pre-backup': 0, creating: 0, loading: 1, checking: 1, swapping: 1, done: 2 };
  const current = status === 'succeeded' ? labels.length : at[step];
  return labels.map((label, i) => ({
    label,
    state: i < current ? 'done' : i === current ? (status === 'failed' ? 'failed' : 'running') : 'pending',
  }));
}

/** Whether a failed replace stopped before the swap, so the live database was never touched. */
export function untouched(job: RestoreJobView): boolean {
  return job.mode === 'replace' && job.status === 'failed' && job.step !== 'swapping' && job.step !== 'done';
}

/** The restore job the page follows: the one started here, else the one the server reports as running (after a reload or navigation). */
export function trackedJobId(local: RestoreJobView | null, info: { activeRestore: RestoreJobView | null } | undefined): number | null {
  return local?.id ?? info?.activeRestore?.id ?? null;
}

const ACCOUNT_ID = /^[0-9a-f]{32}$/;

/** The R2 endpoint an Account ID gives, or null while the ID isn't 32 lowercase hex characters. */
export function r2Endpoint(accountId: string): string | null {
  return ACCOUNT_ID.test(accountId) ? `https://${accountId}.r2.cloudflarestorage.com` : null;
}

function isHttpUrl(text: string): boolean {
  try {
    const u = new URL(text);
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname !== '';
  } catch {
    return false;
  }
}

const strip = (endpoint: string): string => endpoint.trim().replace(/\/+$/, '');

/**
 * What the storage form allows. A cloud secret may be left empty only while the server can reuse the saved one:
 * it exists and the endpoint (or R2 account) and access key ID are unchanged (Ruling R2); otherwise it is required.
 * Save also needs a change from what is saved (switching mode counts); Test doesn't, and never applies to local.
 */
export function storageFormState(
  view: BackupStorageView,
  draft: BackupStorageRequest,
): { secretRequired: boolean; canSave: boolean; canTest: boolean; endpointPreview: string | null } {
  if (draft.mode === 'local') return { secretRequired: false, canSave: view.mode !== 'local', canTest: false, endpointPreview: null };

  const endpoint = draft.mode === 'r2' ? r2Endpoint(draft.accountId) : strip(draft.endpoint) === '' ? null : strip(draft.endpoint);
  const saved = view.remote;
  const reusable = saved !== null && saved.secretSet && endpoint !== null && strip(saved.endpoint) === endpoint && saved.accessKeyId === draft.accessKeyId;
  const secretRequired = !reusable;
  const typedSecret = (draft.secretAccessKey ?? '') !== '';

  const filled =
    draft.bucket.trim() !== '' &&
    draft.accessKeyId.trim() !== '' &&
    (draft.mode === 'r2' ? endpoint !== null : endpoint !== null && isHttpUrl(endpoint) && draft.region.trim() !== '');
  const canTest = filled && (!secretRequired || typedSecret);

  const unchanged =
    view.mode === draft.mode &&
    saved !== null &&
    endpoint !== null &&
    strip(saved.endpoint) === endpoint &&
    saved.bucket === draft.bucket &&
    saved.prefix === draft.prefix &&
    saved.accessKeyId === draft.accessKeyId &&
    (draft.mode === 'r2' || (saved.region === draft.region && saved.forcePathStyle === draft.forcePathStyle)) &&
    !typedSecret;

  return { secretRequired, canSave: canTest && !unchanged, canTest, endpointPreview: endpoint };
}

export type DeleteDialogMode = 'backup-then-delete' | 'backup-failed' | 'skip-backup';

/** Which state the delete dialog is in: the normal one, after the pre-delete backup failed, or with "Delete without a backup" ticked. */
export function deleteDialogMode(lastErrorCode: string | null, skipTicked: boolean): DeleteDialogMode {
  if (lastErrorCode !== 'backup_failed') return 'backup-then-delete';
  return skipTicked ? 'skip-backup' : 'backup-failed';
}
