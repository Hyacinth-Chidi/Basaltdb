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
