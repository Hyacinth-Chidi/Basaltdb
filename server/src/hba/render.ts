const IDENT_RE = /^[a-z][a-z0-9_]{2,39}$/;

export const INTERNET_RULES_HEADER =
  '# Written by Basalt: projects with "Allow connections from the internet" on. Changes here are overwritten.';

export function renderInternetRules(projects: { dbName: string; roleName: string }[]): string {
  for (const p of projects) {
    if (!IDENT_RE.test(p.dbName) || !IDENT_RE.test(p.roleName)) {
      throw new Error('Invalid database or role name for pg_hba rule');
    }
  }
  const lines = [...projects]
    .sort((a, b) => (a.dbName < b.dbName ? -1 : a.dbName > b.dbName ? 1 : 0))
    .map(p => `hostssl "${p.dbName}" "${p.roleName}" all scram-sha-256`);
  return [INTERNET_RULES_HEADER, ...lines].join('\n') + '\n';
}
