import type { BackupKind } from '@basalt/shared';

/** Storage keys are relative to the store (an ObjectStore adds its prefix); they never come from user text. */
export const MANIFEST_KEY = 'manifest.json';

const SAFE_NAME = /^[a-z][a-z0-9-]{0,62}$/;

/** UTC `yyyy-mm-ddTHH-MM-SSZ`. */
function utcStamp(at: Date): string {
  return `${at.toISOString().slice(0, 19).replaceAll(':', '-')}Z`;
}

function checkId(id: number): void {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error(`invalid backup id: ${id}`);
}

/** `projects/<name>/<UTC ts>-<kind>-<id>.dump` */
export function projectKey(name: string, kind: BackupKind, id: number, at: Date): string {
  if (!SAFE_NAME.test(name)) throw new Error(`invalid project name for a storage key: ${JSON.stringify(name)}`);
  checkId(id);
  return `projects/${name}/${utcStamp(at)}-${kind}-${id}.dump`;
}

/** `basalt/<UTC ts>-meta-<id>.dump` */
export function metaKey(id: number, at: Date): string {
  checkId(id);
  return `basalt/${utcStamp(at)}-meta-${id}.dump`;
}

/** `yyyymmdd-hhmm` in the process's time zone (TZ). */
export function localStamp(d: Date): string {
  const pad = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

/** `<project or basalt>-<local yyyymmdd-hhmm>-<kind>.dump`, in the process's time zone (TZ). */
export function downloadFilename(projectName: string | null, kind: BackupKind, startedAt: Date): string {
  return `${projectName ?? 'basalt'}-${localStamp(startedAt)}-${kind}.dump`;
}
