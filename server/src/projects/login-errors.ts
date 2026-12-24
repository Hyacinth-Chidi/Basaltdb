/** What the messages need to know about the project whose role failed to log in. */
export interface LoginSubject { name: string; roleName: string; connectionLimit: number }

export function passwordRefusedMessage(p: LoginSubject): string {
  return `Postgres refused ${p.roleName}'s stored password. If it was changed outside Basaltdb, use Reset password in ${p.name}'s Settings, then update your app's URL.`;
}

/**
 * A readable message for a failed login as the project role, by SQLSTATE: 28P01 wrong password, 53300 no connection
 * slot, 3D000 no such database. Anything else is null: the caller says it in its own words.
 */
export function projectLoginMessage(e: unknown, p: LoginSubject): string | null {
  switch ((e as { code?: unknown } | null)?.code) {
    case '28P01':
      return passwordRefusedMessage(p);
    case '53300':
      return `No connection is free for ${p.roleName}: ${p.connectionLimit < 0 ? 'Postgres is full. Close some connections' : `it is at its limit of ${p.connectionLimit}, or Postgres is full. Close some connections, or raise the limit in ${p.name}'s Settings`}.`;
    case '3D000':
      return `${p.name}'s database isn't there right now. A restore may be swapping it; try again in a moment.`;
    default:
      return null;
  }
}
