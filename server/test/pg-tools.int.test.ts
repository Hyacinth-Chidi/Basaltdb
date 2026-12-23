import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import pg from 'pg';
import { Network, type StartedNetwork } from 'testcontainers';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DUMP_ARGS, LocalPgTools, restoreArgs, ToolError, toolEnv } from '../src/backups/pg-tools.js';
import { createPool } from '../src/db/meta.js';
import { pgAdmin } from '../src/projects/pg-admin.js';
import { scramVerifier } from '../src/projects/secrets.js';
import { testConfig } from './helpers/app.js';
import { DockerPgTools } from './helpers/docker-pg-tools.js';
import { startPg, type TestPg } from './helpers/pg.js';

let network: StartedNetwork;
let pg18: TestPg;
let admin: pg.Pool;
let tools: DockerPgTools;
const passwords = new Map<string, string>();
let nextProjectId = 1;

/** A project role and database, made the way ProjectService makes them. */
async function createProject(name: string): Promise<void> {
  const password = randomBytes(12).toString('hex');
  await pgAdmin.createRoleAndDatabase(admin, {
    db: name, role: name, verifier: scramVerifier(password), connectionLimit: 10, marker: `basalt:project:${nextProjectId++}`,
  });
  passwords.set(name, password);
}

async function connect(database: string, user: string, password: string): Promise<pg.Client> {
  const c = new pg.Client({ host: pg18.endpoint.host, port: pg18.endpoint.port, user, password, database });
  await c.connect();
  return c;
}

/** Runs `sql` as the project's own role in its own database: what the project's user can do. */
async function asRole<R extends pg.QueryResultRow = pg.QueryResultRow>(name: string, sql: string): Promise<R[]> {
  const c = await connect(name, name, passwords.get(name)!);
  try {
    return (await c.query<R>(sql)).rows;
  } finally {
    await c.end();
  }
}

async function asAdmin<R extends pg.QueryResultRow = pg.QueryResultRow>(database: string, sql: string): Promise<R[]> {
  const c = await connect(database, pg18.user, pg18.password);
  try {
    return (await c.query<R>(sql)).rows;
  } finally {
    await c.end();
  }
}

async function collect(r: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const c of r) chunks.push(c as Buffer);
  return Buffer.concat(chunks);
}

async function dump(database: string): Promise<Buffer> {
  const run = tools.run('pg_dump', { major: 18, database }, [...DUMP_ARGS]);
  run.stdin.end();
  const [bytes] = await Promise.all([collect(run.stdout), run.done]);
  return bytes;
}

/**
 * Feeds `bytes` to pg_restore, logged in as the project `role` (as a project restore runs) or, for null, as basalt_admin;
 * resolves or rejects with the tool's own outcome.
 */
async function restore(bytes: Buffer, database: string, role: string | null): Promise<void> {
  const login = role === null ? undefined : { user: role, password: passwords.get(role)! };
  const run = tools.run('pg_restore', { major: 18, database, login }, restoreArgs(null));
  // A tool that fails stops reading; its ToolError (from done) is the error that matters, not the broken pipe.
  const fed = pipeline(Readable.from([bytes]), run.stdin).catch(() => {});
  run.stdout.resume();
  await run.done;
  await fed;
}

async function restoreError(bytes: Buffer, database: string, role: string): Promise<ToolError> {
  const err = await restore(bytes, database, role).then(() => null, (e: unknown) => e);
  expect(err).toBeInstanceOf(ToolError);
  return err as ToolError;
}

interface DbObject { name: string; kind: string; owner: string }

/**
 * The project's own objects in `public`, and its extensions. Members of a trusted extension are left out: Postgres
 * gives those to the bootstrap superuser by design, in the source as much as in any restore.
 */
async function objects(database: string): Promise<DbObject[]> {
  return asAdmin<DbObject>(database, `
    select c.relname as name, c.relkind::text as kind, pg_catalog.pg_get_userbyid(c.relowner) as owner
      from pg_catalog.pg_class c
     where c.relnamespace = 'public'::pg_catalog.regnamespace
       and not exists (select 1 from pg_catalog.pg_depend d
                        where d.classid = 'pg_catalog.pg_class'::pg_catalog.regclass and d.objid = c.oid and d.deptype = 'e')
    union all
    select p.proname, 'function', pg_catalog.pg_get_userbyid(p.proowner)
      from pg_catalog.pg_proc p
     where p.pronamespace = 'public'::pg_catalog.regnamespace
       and not exists (select 1 from pg_catalog.pg_depend d
                        where d.classid = 'pg_catalog.pg_proc'::pg_catalog.regclass and d.objid = p.oid and d.deptype = 'e')
    union all
    select e.extname, 'extension', pg_catalog.pg_get_userbyid(e.extowner)
      from pg_catalog.pg_extension e
     where e.extname <> 'plpgsql'
    order by 2, 1`);
}

const shapes = (objs: DbObject[]) => objs.map(({ name, kind }) => `${kind}:${name}`);

/** Row data, sequence state and the function, view and extension at work, as one comparable value. */
async function contents(database: string): Promise<unknown> {
  return asAdmin(database, `
    select (select pg_catalog.md5(pg_catalog.string_agg(i::text, ',' order by i.id)) from public.items i) as items,
           (select pg_catalog.md5(pg_catalog.string_agg(n::text, ',' order by n.id)) from public.notes n) as notes,
           (select pg_catalog.count(*) from public.expensive) as expensive,
           (select last_value from public.order_no) as order_no,
           (select p.prosecdef from pg_catalog.pg_proc p where p.oid = 'public.next_order'::pg_catalog.regproc) as secdef,
           pg_catalog.encode(public.digest('basalt', 'sha256'), 'hex') as digest,
           pg_catalog.pg_get_indexdef('public.items_lower_name'::pg_catalog.regclass) as index_def`);
}

const exec = promisify(execFile);

/** Polls for up to `ms` until `docker ps -a` no longer lists the container (`--rm` removes it once it has stopped). */
async function containerGone(name: string, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const { stdout } = await exec('docker', ['ps', '-a', '-q', '--filter', `name=^/${name}$`]);
    if (stdout.trim() === '') return true;
    await sleep(200);
  }
  return false;
}

beforeAll(async () => {
  network = await new Network().start();
  pg18 = await startPg(18, undefined, { network, alias: 'pg18' });
  admin = createPool(pg18.endpoint, pg18.user, pg18.password, 'postgres', 2);
  tools = new DockerPgTools(network, (major) => `pg${major}`, pg18.password);
  await createProject('shop');
  await asRole('shop', `
    create extension pgcrypto;
    create table items (
      id bigint generated by default as identity primary key,
      name text not null,
      price numeric(10, 2) not null,
      token text not null default encode(gen_random_bytes(8), 'hex')
    );
    insert into items (name, price) select 'item ' || i, i * 1.5 from generate_series(1, 500) i;
    create sequence order_no start 1000;
    select nextval('order_no'), nextval('order_no');
    create view expensive as select id, name from items where price > 100;
    create index items_lower_name on items (lower(name));
    create function next_order() returns bigint language plpgsql security definer set search_path = pg_catalog, public
      as $$ begin return nextval('public.order_no'); end $$;
    -- Most of the archive is this table's data, so cutting it halfway lands after the schema has been applied.
    create table notes (id int primary key, body text not null);
    insert into notes select i, encode(gen_random_bytes(96), 'hex') from generate_series(1, 20000) i;
  `);
}, 180_000);

afterAll(async () => {
  await admin?.end();
  await pg18?.stop();
  await network?.stop();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('pg_dump and pg_restore', () => {
  it('dump then restore into a fresh database recreates every object and row', async () => {
    await createProject('shop_copy');
    await restore(await dump('shop'), 'shop_copy', 'shop_copy');

    const source = shapes(await objects('shop'));
    expect(source).toEqual(expect.arrayContaining([
      'r:items', 'r:notes', 'v:expensive', 'S:order_no', 'S:items_id_seq', 'i:items_lower_name', 'i:items_pkey',
      'function:next_order', 'extension:pgcrypto',
    ]));
    expect(shapes(await objects('shop_copy'))).toEqual(source);
    expect(await contents('shop_copy')).toEqual(await contents('shop'));
    // The restored function works for the new project's own user.
    expect(await asRole<{ n: string }>('shop_copy', 'select public.next_order() as n')).toEqual([{ n: '1002' }]);
  });

  it('with a login, a tool connects as that user instead of basalt_admin', async () => {
    await createProject('outsider');
    const login = { user: 'outsider', password: passwords.get('outsider')! };
    const run = (database: string) => {
      const r = tools.run('pg_dump', { major: 18, database, login }, [...DUMP_ARGS]);
      r.stdin.end();
      r.stdout.resume();
      return r.done;
    };
    // Its own database, yes; shop's, no (CONNECT is revoked from PUBLIC), as for any other session of that role.
    await run('outsider');
    await expect(run('shop')).rejects.toThrow(/permission denied for database "shop"/);
  });

  it('restored objects are owned by the project role', async () => {
    await createProject('shop_owned');
    await restore(await dump('shop'), 'shop_owned', 'shop_owned');

    const restored = await objects('shop_owned');
    expect(restored.length).toBeGreaterThan(5);
    for (const o of restored) expect(o, `${o.kind} ${o.name}`).toMatchObject({ owner: 'shop_owned' });
    expect(restored.filter((o) => o.owner === 'basalt_admin')).toEqual([]);
  });

  it('a database-level search_path does not reach tool sessions', async () => {
    await asRole('shop', 'alter database shop set search_path = public');
    try {
      await createProject('shop_path');
      await restore(await dump('shop'), 'shop_path', 'shop_path');
      expect(shapes(await objects('shop_path'))).toEqual(shapes(await objects('shop')));
      expect(await contents('shop_path')).toEqual(await contents('shop'));
    } finally {
      await asRole('shop', 'alter database shop reset search_path');
    }
  });

  it('pg_restore fails and nothing is left in the target when the stream is cut halfway', async () => {
    const archive = await dump('shop');
    await createProject('shop_cut');

    // The archive is mostly `notes` rows, so its first half holds the whole schema and pg_restore applies it first.
    const err = await restoreError(archive.subarray(0, Math.floor(archive.length / 2)), 'shop_cut', 'shop_cut');
    expect(err.exitCode).toBe(1);
    expect(err.stderrTail).toContain('could not read from input file: end of file');
    expect(await objects('shop_cut')).toEqual([]);
  });

  it('ToolError carries the stderr tail', async () => {
    await createProject('shop_err');
    const garbage = await restoreError(Buffer.from('this is not a pg_dump archive'), 'shop_err', 'shop_err');
    expect(garbage.exitCode).toBe(1);
    expect(garbage.stderrTail).toContain('input file does not appear to be a valid archive');
    expect(garbage.message).toContain('input file does not appear to be a valid archive');

    // pg_restore echoes a failing statement in full after the error, so a long one runs the stderr past 2 KB: the
    // error line leads, then as much of the end as fits.
    await createProject('noisy');
    await asRole('noisy', `create table t (v text check (v <> 'HEAD_MARK${'x'.repeat(4000)}TAIL_MARK'))`);
    const archive = await dump('noisy');
    await createProject('noisy_copy');
    await restore(archive, 'noisy_copy', 'noisy_copy');
    const long = await restoreError(archive, 'noisy_copy', 'noisy_copy');
    expect(long.stderrTail).toMatch(/^pg_restore: error: [^\n]*relation "t" already exists\n…\n/);
    expect(Buffer.byteLength(long.stderrTail)).toBeLessThanOrEqual(2048);
    expect(long.stderrTail).toContain('TAIL_MARK');
    expect(long.stderrTail).not.toContain('HEAD_MARK');
    expect(Buffer.byteLength(long.message)).toBeLessThan(2048 + 100);
  });

  it('kill() stops a running dump: done rejects with a ToolError and no container is left', async () => {
    // A session holds a table lock, so pg_dump waits inside its container (for up to its 60 s lock timeout).
    const holder = await connect('shop', pg18.user, pg18.password);
    try {
      await holder.query('begin');
      await holder.query('lock table public.items in access exclusive mode');
      const run = tools.run('pg_dump', { major: 18, database: 'shop' }, [...DUMP_ARGS]);
      run.stdin.end();
      run.stdout.resume();
      const waiting = async () => (await asAdmin<{ n: number }>('postgres', `
        select pg_catalog.count(*)::int as n from pg_catalog.pg_stat_activity
         where datname = 'shop' and application_name = 'basalt' and wait_event_type = 'Lock'`))[0]!.n === 1;
      for (let i = 0; i < 100 && !(await waiting()); i++) await sleep(200);
      expect(await waiting()).toBe(true);

      run.kill();
      const err = await run.done.then(() => null, (e: unknown) => e);
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).exitCode).toBeNull();
      // Well inside the lock timeout: the container was stopped, it didn't just finish.
      expect(await containerGone(run.container, 15_000)).toBe(true);
    } finally {
      await holder.query('rollback').catch(() => {});
      await holder.end();
    }
  });

  it('a missing binary fails with "isn\'t installed in this container"', async () => {
    const empty = mkdtempSync(path.join(tmpdir(), 'basalt-no-tools-'));
    vi.stubEnv('PATH', empty);
    try {
      const run = new LocalPgTools(testConfig(pg18)).run('pg_dump', { major: 18, database: 'shop' }, [...DUMP_ARGS]);
      await expect(run.done).rejects.toThrow("pg_dump isn't installed in this container");
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('tool arguments and environment', () => {
  it('dump and restore use the fixed arguments, with --role only for a project role', () => {
    expect(DUMP_ARGS).toEqual(['-Fc', '--no-owner', '--no-acl', '--lock-wait-timeout=60s']);
    expect(restoreArgs('shop')).toEqual(['--no-owner', '--no-acl', '--role=shop', '--single-transaction', '--exit-on-error']);
    expect(restoreArgs(null)).toEqual(['--no-owner', '--no-acl', '--single-transaction', '--exit-on-error']);
  });

  it('tool env pins search_path and contains nothing else from process.env', () => {
    vi.stubEnv('PATH', '/usr/local/bin:/usr/bin:/bin');
    // libpq reads all of these; none may reach a tool from the dashboard's own environment.
    vi.stubEnv('PGSSLMODE', 'disable');
    vi.stubEnv('PGPASSFILE', '/tmp/planted');
    vi.stubEnv('PGSERVICEFILE', '/tmp/planted');
    vi.stubEnv('PGTARGETSESSIONATTRS', 'any');
    vi.stubEnv('BASALT_SECRET_KEY', 'must-not-leak');

    expect(toolEnv({ host: 'basalt-pg18', port: 5432 }, 'basalt_admin', 's3cret', 'shop')).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      PGHOST: 'basalt-pg18',
      PGPORT: '5432',
      PGUSER: 'basalt_admin',
      PGPASSWORD: 's3cret',
      PGDATABASE: 'shop',
      PGCONNECT_TIMEOUT: '10',
      PGAPPNAME: 'basalt',
      PGOPTIONS: '-c search_path=pg_catalog,pg_temp',
    });
  });
});
