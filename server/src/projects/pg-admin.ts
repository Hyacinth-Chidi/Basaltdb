import type pg from 'pg';
import { quoteIdent } from '../db/meta.js';
import { SCRAM_VERIFIER_RE } from './secrets.js';

const IDENT_RE = /^[a-z][a-z0-9_]{2,39}$/;

function ident(name: string): string {
  if (!IDENT_RE.test(name)) throw new Error(`invalid identifier: ${name}`);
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
 * Creates the login role, then its database. If a step fails it undoes only what this call made, so a database
 * or role that was already there is never dropped.
 */
export async function createRoleAndDatabase(
  pool: pg.Pool,
  p: { db: string; role: string; verifier: string; connectionLimit: number },
): Promise<void> {
  const db = ident(p.db);
  const role = ident(p.role);
  if (!SCRAM_VERIFIER_RE.test(p.verifier)) throw new Error('invalid SCRAM verifier');
  if (!Number.isInteger(p.connectionLimit) || p.connectionLimit < -1) throw new Error('invalid connection limit');
  await pool.query(
    `CREATE ROLE ${role} WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS ` +
    `CONNECTION LIMIT ${p.connectionLimit} PASSWORD '${p.verifier}'`,
  );
  try {
    await pool.query(`CREATE DATABASE ${db} OWNER ${role}`);
  } catch (e) {
    await pool.query(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    throw e;
  }
  try {
    await pool.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
  } catch (e) {
    await dropRoleAndDatabase(pool, { db: p.db, role: p.role }).catch(() => {});
    throw e;
  }
}

export async function dropRoleAndDatabase(pool: pg.Pool, p: { db: string; role: string }): Promise<void> {
  const db = ident(p.db);
  const role = ident(p.role);
  await pool.query(`DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
  await pool.query(`DROP ROLE IF EXISTS ${role}`);
}

/** Injectable so tests can override a single function. */
export const pgAdmin = { dbOrRoleExists, createRoleAndDatabase, dropRoleAndDatabase };
export type PgAdmin = typeof pgAdmin;
