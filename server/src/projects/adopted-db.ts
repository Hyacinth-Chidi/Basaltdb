import type pg from 'pg';
import { quoteIdent } from '../db/meta.js';

/**
 * Replacing an adopted database (RestoreService). Its owner, encoding, locale, grants, settings and connection limit
 * are the owner's, so the replacement copies them; and since its login may be a superuser, which no connection limit
 * stops, its app is paused by moving the database out of the way instead.
 */
const TEMP_RE = /^basalt_(restore|old|hold)_[0-9]+$/;

function temp(name: string): string {
  if (!TEMP_RE.test(name)) throw new Error(`invalid temporary database name: ${name}`);
  return quoteIdent(name);
}

const literal = (v: string): string => {
  const quoted = `'${v.replaceAll("'", "''").replaceAll('\\', '\\\\')}'`;
  return v.includes('\\') ? ` E${quoted}` : quoted;
};

/** Settings holding a list of names, each quoted on its own: as pg_dump's variable_is_guc_list_quote(). */
const LIST_SETTINGS = new Set([
  'local_preload_libraries', 'search_path', 'session_preload_libraries', 'shared_preload_libraries', 'temp_tablespaces', 'unix_socket_directories',
]);

/** The names in a list setting's stored value: `"$user", public` → `$user`, `public`. */
export function splitList(value: string): string[] {
  const out: string[] = [];
  const re = /\s*(?:"((?:[^"]|"")*)"|([^,"]*?))\s*(?:,|$)/y;
  while (re.lastIndex < value.length) {
    const m = re.exec(value);
    if (!m) throw new Error(`can't read the setting value ${JSON.stringify(value)}`);
    out.push(m[1] !== undefined ? m[1].replaceAll('""', '"') : m[2]!);
  }
  return out;
}

/** `name=value`, as pg_db_role_setting keeps it → what follows SET. */
export function settingClause(entry: string): string {
  const at = entry.indexOf('=');
  if (at <= 0) throw new Error(`can't read the setting ${JSON.stringify(entry)}`);
  const name = entry.slice(0, at);
  const value = entry.slice(at + 1);
  const items = LIST_SETTINGS.has(name.toLowerCase()) ? splitList(value) : [value];
  return `${quoteIdent(name)} TO ${items.length === 0 ? "''" : items.map(literal).join(', ')}`;
}

interface Shape {
  owner: string; encoding: string; collate: string; ctype: string; tablespace: string; limit: number; version: number;
  provider: string | null; locale: string | null; rules: string | null;
}

/** `temp`, empty, with `like`'s owner, encoding, locale, tablespace and connection limit; only superusers can connect to it. */
export async function createLike(pool: pg.Pool, p: { temp: string; like: string }): Promise<void> {
  const db = temp(p.temp);
  const { rows: [v] } = await pool.query<{ v: number }>("select current_setting('server_version_num')::int / 10000 as v");
  const version = v!.v;
  // The locale's columns came with 15 (provider, ICU), 16 (ICU rules), and were renamed in 17.
  const locale = version >= 17 ? 'd.datlocale' : version >= 15 ? 'd.daticulocale' : 'null::text';
  const { rows: [s] } = await pool.query<Shape>(
    `select pg_get_userbyid(d.datdba)::text as owner, pg_encoding_to_char(d.encoding)::text as encoding, d.datcollate::text as collate,
            d.datctype::text as ctype, t.spcname::text as tablespace, d.datconnlimit as "limit", ${version} as version,
            ${version >= 15 ? 'd.datlocprovider::text' : 'null::text'} as provider, ${locale}::text as locale,
            ${version >= 16 ? 'd.daticurules::text' : 'null::text'} as rules
     from pg_database d join pg_tablespace t on t.oid = d.dattablespace where d.datname = $1`,
    [p.like],
  );
  if (!s) throw new Error(`there is no database named ${p.like}`);
  const provider = s.provider === 'i'
    ? ` LOCALE_PROVIDER icu ICU_LOCALE ${literal(s.locale!)}${s.rules === null ? '' : ` ICU_RULES ${literal(s.rules)}`}`
    : s.provider === 'b' ? ` LOCALE_PROVIDER builtin BUILTIN_LOCALE ${literal(s.locale!)}`
      : s.provider === 'c' ? ' LOCALE_PROVIDER libc' : '';
  await pool.query(
    `CREATE DATABASE ${db} TEMPLATE template0 OWNER ${quoteIdent(s.owner)} ENCODING ${literal(s.encoding)} LC_COLLATE ${literal(s.collate)} `
    + `LC_CTYPE ${literal(s.ctype)}${provider} TABLESPACE ${quoteIdent(s.tablespace)} CONNECTION LIMIT ${s.limit}`,
  );
  await pool.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC`);
}

/** `like`'s grants, settings (its own, and roles' in it) and comment, on `temp`. After the load, which they could affect. */
export async function dressLike(pool: pg.Pool, p: { temp: string; like: string }): Promise<void> {
  const db = temp(p.temp);
  const { rows: grants } = await pool.query<{ grantee: string | null; privilege: string; grantable: boolean }>(
    `select case when a.grantee = 0 then null else pg_get_userbyid(a.grantee)::text end as grantee, a.privilege_type as privilege, a.is_grantable as grantable
     from pg_database d cross join lateral aclexplode(coalesce(d.datacl, acldefault('d', d.datdba))) a where d.datname = $1`,
    [p.like],
  );
  const { rows: [owner] } = await pool.query<{ name: string }>(
    'select pg_get_userbyid(datdba)::text as name from pg_database where datname = $1', [p.like],
  );
  if (!owner) throw new Error(`there is no database named ${p.like}`);
  await pool.query(`REVOKE ALL ON DATABASE ${db} FROM PUBLIC, ${quoteIdent(owner.name)}`);
  for (const g of grants) {
    // PUBLIC can't be given a grant option.
    const option = g.grantable && g.grantee !== null ? ' WITH GRANT OPTION' : '';
    await pool.query(`GRANT ${g.privilege} ON DATABASE ${db} TO ${g.grantee === null ? 'PUBLIC' : quoteIdent(g.grantee)}${option}`);
  }
  const { rows: settings } = await pool.query<{ role: string | null; entry: string }>(
    `select case when s.setrole = 0 then null else pg_get_userbyid(s.setrole)::text end as role, e.entry
     from pg_db_role_setting s join pg_database d on d.oid = s.setdatabase cross join lateral unnest(s.setconfig) with ordinality e(entry, n)
     where d.datname = $1 order by s.setrole, e.n`,
    [p.like],
  );
  for (const s of settings) {
    const who = s.role === null ? `DATABASE ${db}` : `ROLE ${quoteIdent(s.role)} IN DATABASE ${db}`;
    await pool.query(`ALTER ${who} SET ${settingClause(s.entry)}`);
  }
  const { rows: [c] } = await pool.query<{ comment: string | null }>(
    "select shobj_description(oid, 'pg_database') as comment from pg_database where datname = $1", [p.like],
  );
  if (c?.comment) await pool.query(`COMMENT ON DATABASE ${db} IS ${literal(c.comment)}`);
}

const endSessions = (client: pg.ClientBase | pg.Pool, db: string): Promise<unknown> => client.query(
  'select count(pg_terminate_backend(pid)) from pg_stat_activity where datname = $1 and pid <> pg_backend_pid()', [db],
);

/**
 * The names a replace moves databases between. `hold`: an empty database that keeps the live name taken while the live
 * one is away, because an app that finds its database missing may make a new one (`prisma migrate deploy` does), and
 * that one would then be taken for the real one. `found`: where such a database goes if there is one all the same.
 */
export interface SwapNames { live: string; temp: string; old: string; hold: string; found: string }
/** Which database is which, by the ids Postgres gave them: names change hands here, ids don't. */
export interface SwapOids { live: number; temp: number; hold: number }

async function oidOf(on: pg.ClientBase | pg.Pool, name: string): Promise<number | null> {
  const { rows } = await on.query<{ oid: number }>('select oid from pg_database where datname = $1', [name]);
  return rows[0]?.oid ?? null;
}

async function transaction(pool: pg.Pool, fn: (c: pg.PoolClient) => Promise<void>): Promise<void> {
  const client = await pool.connect();
  let broken: Error | undefined;
  try {
    await client.query('BEGIN');
    try {
      await fn(client);
      await client.query('COMMIT');
    } catch (e) {
      await client.query('ROLLBACK').catch((re: Error) => { broken = re; });
      throw e;
    }
  } finally {
    client.release(broken);
  }
}

/** Inside the transaction that renames: each name now belongs to the database it should, or nothing is renamed. */
async function expectAt(c: pg.ClientBase, at: Array<[name: string, oid: number]>): Promise<void> {
  for (const [name, oid] of at) {
    if (await oidOf(c, name) !== oid) throw new Error(`another database has taken the name ${name}`);
  }
}

/** Makes `hold`, while the app keeps running, and notes which database is which. */
export async function prepareSwap(pool: pg.Pool, n: SwapNames): Promise<SwapOids> {
  await pool.query(`CREATE DATABASE ${temp(n.hold)} TEMPLATE template0 ALLOW_CONNECTIONS false`);
  const [live, incoming, hold] = await Promise.all([oidOf(pool, n.live), oidOf(pool, n.temp), oidOf(pool, n.hold)]);
  if (live === null || incoming === null || hold === null) throw new Error(`${n.live}, ${n.temp} or ${n.hold} isn't there any more`);
  return { live, temp: incoming, hold };
}

/**
 * Pauses the app: `live` stops taking connections, its sessions are ended, and in one step it becomes `old`, where
 * Basalt can still read it, and `hold`, which takes no connections, takes its name. Undone by putBackAdopted.
 */
export async function moveAway(pool: pg.Pool, n: SwapNames, oids: SwapOids): Promise<void> {
  await pool.query(`ALTER DATABASE ${quoteIdent(n.live)} WITH ALLOW_CONNECTIONS false`);
  await endSessions(pool, n.live);
  await transaction(pool, async (c) => {
    // A rename waits up to 5 s for the database's sessions to go, then fails.
    await c.query(`ALTER DATABASE ${quoteIdent(n.live)} RENAME TO ${temp(n.old)}`);
    await c.query(`ALTER DATABASE ${temp(n.hold)} RENAME TO ${quoteIdent(n.live)}`);
    await c.query(`ALTER DATABASE ${temp(n.old)} WITH ALLOW_CONNECTIONS true`);
    await expectAt(c, [[n.old, oids.live], [n.live, oids.hold]]);
  });
}

/** `temp` takes the live name from `hold`, in one step. */
export async function moveIn(pool: pg.Pool, n: SwapNames, oids: SwapOids): Promise<void> {
  await endSessions(pool, n.temp);
  await transaction(pool, async (c) => {
    await c.query(`ALTER DATABASE ${quoteIdent(n.live)} RENAME TO ${temp(n.hold)}`);
    await c.query(`ALTER DATABASE ${temp(n.temp)} RENAME TO ${quoteIdent(n.live)}`);
    await expectAt(c, [[n.hold, oids.hold], [n.live, oids.temp]]);
  });
}

/** Whether moveIn went through, whatever it reported. */
export async function movedIn(pool: pg.Pool, n: SwapNames, oids: SwapOids): Promise<boolean> {
  return await oidOf(pool, n.live) === oids.temp;
}

/**
 * Undoes moveAway, however far it got: the live database under its own name, taking connections. True when somebody
 * else's database had the name: it is kept, as `found`.
 */
export async function putBackAdopted(pool: pg.Pool, n: SwapNames, oids: SwapOids): Promise<boolean> {
  const { rows: [real] } = await pool.query<{ name: string }>('select datname::text as name from pg_database where oid = $1', [oids.live]);
  if (!real) throw new Error(`the database that was ${n.live} isn't on the server any more`);
  let found = false;
  if (real.name !== n.live) {
    const holder = await oidOf(pool, n.live);
    found = holder !== null && holder !== oids.hold;
    if (found) {
      await pool.query(`ALTER DATABASE ${quoteIdent(n.live)} WITH ALLOW_CONNECTIONS false`);
      await endSessions(pool, n.live);
    }
    await endSessions(pool, real.name);
    await transaction(pool, async (c) => {
      if (holder !== null) await c.query(`ALTER DATABASE ${quoteIdent(n.live)} RENAME TO ${quoteIdent(found ? n.found : n.hold)}`);
      if (found) await c.query(`ALTER DATABASE ${quoteIdent(n.found)} WITH ALLOW_CONNECTIONS true`);
      await c.query(`ALTER DATABASE ${quoteIdent(real.name)} RENAME TO ${quoteIdent(n.live)}`);
      await expectAt(c, [[n.live, oids.live], ...(holder === null ? [] : [[found ? n.found : n.hold, holder] as [string, number]])]);
    });
  }
  await pool.query(`ALTER DATABASE ${quoteIdent(n.live)} WITH ALLOW_CONNECTIONS true`);
  return found;
}

/** Injectable so tests can fail a single step. */
export const adoptedDb = { createLike, dressLike, prepareSwap, moveAway, moveIn, movedIn, putBackAdopted };
export type AdoptedDb = typeof adoptedDb;
