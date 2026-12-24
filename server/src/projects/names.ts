import { localStamp } from '../backups/keys.js';

export const RESERVED_NAMES: readonly string[] = [
  'postgres', 'template0', 'template1', 'basalt', 'basalt_admin',
  'public', 'none', 'all', 'sameuser', 'samerole', 'samehost', 'samenet',
  'replication', 'current_user', 'current_role', 'session_user',
];

export type NameResult = { ok: true; dbName: string } | { ok: false; message: string };

/** Messages are checked in this order; shared/fixtures/project-names.json is the source of truth. */
export function validateProjectName(name: string): NameResult {
  if (name === '') return { ok: false, message: 'Enter a name.' };
  if (name.length < 3 || name.length > 40) return { ok: false, message: 'Use 3–40 characters.' };
  if (!/^[A-Za-z]/.test(name)) return { ok: false, message: 'Start with a letter.' };
  if (!/^[a-z][a-z0-9-]*$/.test(name)) return { ok: false, message: 'Use lowercase letters, digits and hyphens.' };
  const dbName = name.replaceAll('-', '_');
  if (RESERVED_NAMES.includes(dbName) || dbName.startsWith('pg_') || dbName.startsWith('basalt_')) {
    return { ok: false, message: `“${name}” is reserved. Pick another name.` };
  }
  return { ok: true, dbName };
}

/** `-restore-<yyyymmdd>-<hhmm>`: 22 characters, leaving 18 of the 40 for the base. */
const RESTORE_SUFFIX_LENGTH = '-restore-yyyymmdd-hhmm'.length;

/**
 * The name of a project restored from a backup of `base` that started at `at`: `<base>-restore-<yyyymmdd>-<hhmm>` in
 * local time, with `base` cut to fit 40 characters (its first 18, as the suffix takes 22) and no trailing hyphen.
 * shared/fixtures/restore-names.json is the source of truth.
 */
export function restoreProjectName(base: string, at: Date): string {
  const cut = base.slice(0, 40 - RESTORE_SUFFIX_LENGTH).replace(/-+$/, '');
  return `${cut}-restore-${localStamp(at)}`;
}

/**
 * A project name for an adopted database: its own, cleaned up to the rules (`"Weird DB"` → `weird-db`), with `-2`, `-3`…
 * when that is taken. The database keeps its name.
 */
export function suggestProjectName(dbName: string, taken: ReadonlySet<string>): string {
  let base = dbName.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  if (base.length < 3) base = `${base === '' ? 'db' : base}-app`;
  if (!validateProjectName(base).ok) base = `app-${base}`.slice(0, 40).replace(/-+$/, '');
  for (let n = 1; ; n++) {
    const suffix = n === 1 ? '' : `-${n}`;
    const candidate = `${base.slice(0, 40 - suffix.length).replace(/-+$/, '')}${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
}
