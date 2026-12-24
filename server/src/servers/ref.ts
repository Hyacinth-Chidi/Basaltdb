import type { PgEndpoint } from '../config.js';

/** Which server: the major version of one of Basalt's own, or the row id of a connected one. */
export type ServerRef = number | { connectedId: number };

/** How Basalt logs in to a server as its superuser. */
export interface AdminLogin { endpoint: PgEndpoint; user: string; password: string }

export const isManaged = (ref: ServerRef): ref is number => typeof ref === 'number';
/** A ServerRef as a Map key. */
export const refKey = (ref: ServerRef): string => (isManaged(ref) ? `pg${ref}` : `connected:${ref.connectedId}`);

/** What to call a project's server in a message. */
export function serverLabel(p: { server: ServerRef; majorVersion: number; serverName: string }): string {
  return isManaged(p.server) ? `Postgres ${p.majorVersion}` : `The server “${p.serverName}”`;
}
