import type pg from 'pg';
import { quoteIdent } from '../db/meta.js';
import { SCRAM_VERIFIER_RE } from './secrets.js';

const MARKER_RE = /^basalt:project:[0-9]+$/;
const IDENT_RE = /^[a-z][a-z0-9_]{2,39}$/;

function ident(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`invalid identifier: ${name}`);
  return quoteIdent(name);
}

/** The name of something that is already there: an adopted database or its role can have any name Postgres allows. */
function existing(name: string): string {
  if (name === '' || name.includes('\0') || Buffer.byteLength(name) > 63) throw new Error(`invalid identifier: ${name}`);
  return quoteIdent(name);
}

export async function dbOrRoleExists(pool: pg.Pool, db: string, role: string): Promise<boolean> {
  const { rows } = await pool.query<{ taken: boolean }>(
    'select exists (select 1 from pg_database where datname = $1) or exists (select 1 from pg_roles where rolname = $2) as taken',
    [db, role],
  );
  return rows[0]!.taken;
}

/**
 * Creates the login role (tagged with `marker` so crash recovery can tell it is ours), then its database.
 * A failed step is not undone here (see dropOwnedProject).
 */
export async function createRoleAndDatabase(
  pool: pg.Pool,
  p: { db: string; role: string; verifier: string; connectionLimit: number; marker: string },
): Promise<void> {
  ident(p.db); // both names are checked before anything is created
  await createProjectRole(pool, p);
  // No undo here: the caller rolls back with dropOwnedProject, which is safe from any partial state.
  await createProjectDatabase(pool, p);
}

/** createRoleAndDatabase's first step: the login role, tagged with `marker`, in one transaction. */
export async function createProjectRole(
  pool: pg.Pool,
  p: { role: string; verifier: string; connectionLimit: number; marker: string },
): Promise<void> {
  const role = ident(p.role);
  if (!SCRAM_VERIFIER_RE.test(p.verifier)) throw new Error('invalid SCRAM verifier');
  if (!MARKER_RE.test(p.marker)) throw new Error('invalid marker');
  if (!Number.isInteger(p.connectionLimit) || p.connectionLimit < -1) throw new Error('invalid connection limit');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `CREATE ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS ` +
      `CONNECTION LIMIT ${p.connectionLimit} PASSWORD '${p.verifier}'`,
    );
    await client.query(`COMMENT ON ROLE ${role} IS '${p.marker}'`);
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK').catch(() => {});
    throw e;
  } finally {
    client.release();
  }
}

/** createRoleAndDatabase's second step: the role's database, with no rights for PUBLIC. */
export async function createProjectDatabase(pool: pg.Pool, p: { db: string; role: string }): Promise<void> {
  const db = ident(p.db);
  const role = ident(p.role);
  await pool.query(`CREATE DATABASE ${db} OWNER ${role}`);
  await pool.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
}

export async function dropRoleAndDatabase(pool: pg.Pool, p: { db: string; role: string }): Promise<void> {
  const db = ident(p.db);
  const role = ident(p.role);
  await pool.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await pool.query(`DROP ROLE IF EXISTS ${role}`);
}

/**
 * Crash recovery: drops only objects Basalt provably created. The role must carry `marker`, and the database is
 * dropped only if that role owns it. Anything else is left untouched.
 */
export async function dropOwnedProject(
  pool: pg.Pool,
  p: { db: string; role: string; marker: string },
): Promise<{ droppedRole: boolean; droppedDb: boolean }> {
  const db = ident(p.db);
  const role = ident(p.role);
  if (!MARKER_RE.test(p.marker)) throw new Error('invalid marker');
  const r = await pool.query<{ oid: number }>(
    "select oid from pg_authid where rolname = $1 and shobj_description(oid, 'pg_authid') = $2",
    [p.role, p.marker],
  );
  if (r.rowCount === 0) return { droppedRole: false, droppedDb: false };
  const d = await pool.query('select 1 from pg_database where datname = $1 and datdba = $2', [p.db, r.rows[0]!.oid]);
  const droppedDb = (d.rowCount ?? 0) > 0;
  if (droppedDb) await pool.query(`DROP DATABASE ${db} WITH (FORCE)`);
  await pool.query(`DROP ROLE ${role}`);
  return { droppedRole: true, droppedDb };
}

export async function databaseExists(pool: pg.Pool, db: string): Promise<boolean> {
  const { rowCount } = await pool.query('select 1 from pg_database where datname = $1', [db]);
  return (rowCount ?? 0) > 0;
}

/** `pg_database_size` in bytes: the estimate a backup's disk check uses. */
export async function databaseSize(pool: pg.Pool, db: string): Promise<number> {
  const { rows } = await pool.query<{ size: string }>('select pg_catalog.pg_database_size($1::pg_catalog.name) as size', [db]);
  return Number(rows[0]!.size);
}

/** `ALTER ROLE … PASSWORD '<verifier>'`: only a SCRAM verifier is ever interpolated. */
export async function setRolePassword(pool: pg.Pool, p: { role: string; verifier: string }): Promise<void> {
  const role = existing(p.role);
  if (!SCRAM_VERIFIER_RE.test(p.verifier)) throw new Error('invalid SCRAM verifier');
  await pool.query(`ALTER ROLE ${role} PASSWORD '${p.verifier}'`);
}

export async function setConnectionLimit(pool: pg.Pool, p: { role: string; limit: number }): Promise<void> {
  const role = existing(p.role);
  if (!Number.isInteger(p.limit) || p.limit < -1) throw new Error('invalid connection limit');
  await pool.query(`ALTER ROLE ${role} CONNECTION LIMIT ${p.limit}`);
}

/**
 * Pauses a project's app for a replace's "Before restore" backup: its role may no longer log in (CONNECTION LIMIT 0;
 * superusers such as pg_dump's login aren't limited) and its sessions on `db` are ended, each waited for up to 5 s.
 * Throws if one is still there. setConnectionLimit lifts it.
 */
export async function pauseRole(pool: pg.Pool, p: { role: string; db: string }): Promise<void> {
  const role = ident(p.role);
  ident(p.db);
  await pool.query(`ALTER ROLE ${role} CONNECTION LIMIT 0`);
  const sessions = 'from pg_catalog.pg_stat_activity where usename = $1 and datname = $2';
  await pool.query(`select pg_catalog.count(pg_catalog.pg_terminate_backend(pid, 5000)) ${sessions}`, [p.role, p.db]);
  const { rows } = await pool.query<{ n: string }>(`select pg_catalog.count(*) as n ${sessions}`, [p.role, p.db]);
  const left = Number(rows[0]!.n);
  if (left > 0) throw new Error(`${left} session(s) of ${p.role} on ${p.db} didn't end within 5 s`);
}

/** Ends the role's sessions that come from outside `subnet`, or from the gateway itself. Returns how many were ended. */
export async function terminateOutsideSessions(
  pool: pg.Pool,
  p: { role: string; subnet: string; gateway: string },
): Promise<number> {
  const { rows } = await pool.query<{ n: string }>(
    `select count(pg_terminate_backend(pid)) as n from pg_stat_activity
     where usename = $1 and client_addr is not null and (not (client_addr <<= $2::inet) or client_addr = $3::inet)`,
    [p.role, p.subnet, p.gateway],
  );
  return Number(rows[0]!.n);
}

/**
 * A restore's temporary database: `basalt_restore_<job>` (loading), `basalt_old_<job>` (the database it replaced) or
 * `basalt_hold_<job>` (keeps an adopted database's name while that is away).
 */
const TEMP_DB_RE = /^basalt_(restore|old|hold)_[0-9]+$/;

function tempIdent(name: string): string {
  if (!TEMP_DB_RE.test(name)) throw new Error(`invalid temporary database name: ${name}`);
  return ident(name);
}

const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The database a replace loads into: owned by the project role, with no rights for PUBLIC, like the project's own. */
export async function createDatabaseFor(pool: pg.Pool, p: { db: string; owner: string }): Promise<void> {
  const db = tempIdent(p.db);
  const owner = ident(p.owner);
  await pool.query(`CREATE DATABASE ${db} OWNER ${owner}`);
  await pool.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
}

/**
 * Puts `incoming` in the place of `live`, in one session on the server's `postgres` database: `live` stops taking
 * connections and its sessions (and any on `incoming`) are ended; it is renamed to `old`, and `incoming` takes its
 * name. If a step after the first fails, `live` gets its name back and takes connections again before the error is
 * thrown. Dropping `old` is the caller's.
 */
export async function swapDatabase(pool: pg.Pool, p: { live: string; incoming: string; old: string }): Promise<void> {
  const live = ident(p.live);
  const incoming = tempIdent(p.incoming);
  const old = tempIdent(p.old);
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query(`ALTER DATABASE ${live} WITH ALLOW_CONNECTIONS false`);
    let movedAway = false;
    try {
      // A rename waits up to 5 s for the database's other sessions to end, then fails.
      await client.query(
        `select pg_catalog.count(pg_catalog.pg_terminate_backend(pid)) from pg_catalog.pg_stat_activity
         where datname::text = any($1::text[]) and pid <> pg_catalog.pg_backend_pid()`,
        [[p.live, p.incoming]],
      );
      await client.query(`ALTER DATABASE ${live} RENAME TO ${old}`);
      movedAway = true;
      await client.query(`ALTER DATABASE ${incoming} RENAME TO ${live}`);
    } catch (e) {
      try {
        if (movedAway) await client.query(`ALTER DATABASE ${old} RENAME TO ${live}`);
        await client.query(`ALTER DATABASE ${live} WITH ALLOW_CONNECTIONS true`);
      } catch (ue) {
        broken = ue as Error;
        throw new Error(`${reason(e)}; putting ${p.live} back failed too: ${reason(ue)}`, { cause: e });
      }
      throw e;
    }
  } finally {
    client.release(broken);
  }
}

/** `ALTER DATABASE … RENAME`, to or from a restore's temporary name (recovery puts a live database back with it). */
export async function renameDatabase(pool: pg.Pool, from: string, to: string): Promise<void> {
  if (!TEMP_DB_RE.test(from) && !TEMP_DB_RE.test(to)) throw new Error(`refusing to rename ${from} to ${to}: neither is a temporary database`);
  await pool.query(`ALTER DATABASE ${existing(from)} RENAME TO ${existing(to)}`);
}

export async function allowConnections(pool: pg.Pool, db: string): Promise<void> {
  await pool.query(`ALTER DATABASE ${existing(db)} WITH ALLOW_CONNECTIONS true`);
}

/** Drops a restore's temporary database if it is there, ending its sessions. Never anything else. */
export async function dropTempDatabase(pool: pg.Pool, db: string): Promise<void> {
  await pool.query(`DROP DATABASE IF EXISTS ${tempIdent(db)} WITH (FORCE)`);
}

/** Injectable so tests can override a single function. */
export const pgAdmin = {
  dbOrRoleExists, createRoleAndDatabase, dropRoleAndDatabase, dropOwnedProject, databaseExists, databaseSize,
  setRolePassword, setConnectionLimit, terminateOutsideSessions, pauseRole,
  createDatabaseFor, swapDatabase, renameDatabase, allowConnections, dropTempDatabase,
};
export type PgAdmin = typeof pgAdmin;
