import type pg from 'pg';
import type { LimitedReason } from '@basalt/shared';

/** A restore's temporary databases (pg-admin.ts): never the owner's. */
const NOT_TEMP = "!~ '^basalt_(restore|old|hold)_[0-9]+$'";
/** The restore job a database's temporary name belongs to, or null for any other name. */
export function restoreJobOf(database: string): number | null {
  const m = /^basalt_(?:restore|old|hold)_([0-9]+)$/.exec(database);
  return m ? Number(m[1]) : null;
}

export interface FoundDatabase { name: string; owner: string; ownerCanLogin: boolean; sizeBytes: number }
export interface LoginRole { name: string; connectionLimit: number }

/** The server's databases, without `postgres` and the templates. A restore's temporary ones are among them (restoreJobOf). */
export async function listDatabases(pool: pg.Pool): Promise<FoundDatabase[]> {
  const { rows } = await pool.query<{ name: string; owner: string; can_login: boolean; size: string }>(
    `select d.datname::text as name, r.rolname::text as owner, r.rolcanlogin as can_login, pg_database_size(d.oid) as size
     from pg_database d join pg_roles r on r.oid = d.datdba
     where not d.datistemplate and d.datallowconn and d.datname <> 'postgres'
     order by d.datname`,
  );
  return rows.map((r) => ({ name: r.name, owner: r.owner, ownerCanLogin: r.can_login, sizeBytes: Number(r.size) }));
}

/** The roles an app could be using: those that can log in. */
export async function listLogins(pool: pg.Pool): Promise<LoginRole[]> {
  const { rows } = await pool.query<{ name: string; conn: number }>(
    'select rolname::text as name, rolconnlimit as conn from pg_roles where rolcanlogin order by rolname',
  );
  return rows.map((r) => ({ name: r.name, connectionLimit: r.conn }));
}

/**
 * Why changing `role`'s password or limit would reach beyond `db`, or null. Postgres lets every role connect to every
 * database unless told otherwise, so "can log in elsewhere" is read as "is used elsewhere": it owns another database,
 * was granted CONNECT on one by name, or has a session on one now (`postgres` aside: tools connect there by default).
 */
export async function limitedReason(pool: pg.Pool, p: { db: string; role: string; adminUser: string }): Promise<LimitedReason | null> {
  if (p.role === p.adminUser) return 'basalt_admin';
  const { rows } = await pool.query<{ super: boolean; shared: boolean }>(
    `select r.rolsuper as super,
       exists (select 1 from pg_database d where d.datdba = r.oid and d.datname <> $2 and d.datname ${NOT_TEMP})
       or exists (select 1 from pg_database d cross join lateral aclexplode(d.datacl) a
                  where a.grantee = r.oid and a.privilege_type = 'CONNECT' and d.datname <> $2 and d.datname ${NOT_TEMP})
       or exists (select 1 from pg_stat_activity s
                  where s.usesysid = r.oid and s.datname not in ($2, 'postgres') and s.datname ${NOT_TEMP}) as shared
     from pg_roles r where r.rolname = $1`,
    [p.role, p.db],
  );
  const r = rows[0];
  if (!r) return null;
  return r.super ? 'superuser' : r.shared ? 'shared' : null;
}
