import { text } from 'node:stream/consumers';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectRow } from '../src/projects/repo.js';
import { analyzeSql, type AnalyzedStatement } from '../src/sql/analyze.js';
import type { ProjectLogin } from '../src/sql/connect.js';
import { exportQuery } from '../src/sql/export.js';
import { readSchema, SCHEMA_LIMIT } from '../src/sql/schema.js';
import { makeTestApp, type TestApp } from './helpers/app.js';

let t: TestApp;
let project: ProjectRow;
let login: ProjectLogin;

async function as(user: 'admin' | 'project', sql: string, db?: string): Promise<pg.QueryResult> {
  const c = user === 'admin'
    ? new pg.Client({ ...t.pg.endpoint, user: t.pg.user, password: t.pg.password, database: db ?? project.dbName })
    : new pg.Client({ ...t.pg.endpoint, user: login.user, password: login.password, database: login.database });
  await c.connect();
  try { return await c.query(sql); } finally { await c.end(); }
}
async function statement(sql: string): Promise<AnalyzedStatement> {
  const a = await analyzeSql(sql);
  if (!a.ok) throw new Error(a.message);
  return a.statements[0]!;
}

beforeAll(async () => {
  t = await makeTestApp();
  const made = await t.projects.create({ name: 'sql-schema', majorVersion: 18, backupsEnabled: true, internetAccess: false }, { ip: '127.0.0.1' });
  project = made.project;
  login = { major: 18, database: project.dbName, user: project.roleName, password: made.password };
  await as('project', `
    create table orders (id bigint primary key, customer text not null, total numeric, placed_at timestamptz);
    insert into orders select g, 'c' || g, g * 1.5, now() from generate_series(1, 250) g;
    analyze orders;
    create schema billing;
    create table billing.invoices (id int, amount int);
    create view big_orders as select * from orders where total > 100;
    create table lots (g int);
    insert into lots select g from generate_series(1, 150000) g;
    create table seen (a int);
    create function public.writes() returns int language plpgsql as $$ begin insert into seen values (1); return 1; end $$;`);
}, 180_000);
afterAll(async () => { await t?.close(); });

describe('schema', () => {
  it('the schema lists tables with row estimates, columns, types and the primary key', async () => {
    const s = await readSchema(t.deps.config, login);
    expect(s.truncated).toBe(false);
    const names = s.tables.map((x) => `${x.schema}.${x.name}`);
    expect(names.indexOf('billing.invoices')).toBeGreaterThan(names.indexOf('public.orders'));   // public first
    const orders = s.tables.find((x) => x.name === 'orders')!;
    expect(orders).toMatchObject({ schema: 'public', kind: 'table', rowEstimate: 250 });
    expect(orders.columns).toEqual([
      { name: 'id', type: 'bigint', nullable: false, primaryKey: true },
      { name: 'customer', type: 'text', nullable: false, primaryKey: false },
      { name: 'total', type: 'numeric', nullable: true, primaryKey: false },
      { name: 'placed_at', type: 'timestamptz', nullable: true, primaryKey: false },
    ]);
    expect(s.tables.find((x) => x.name === 'big_orders')).toMatchObject({ kind: 'view', rowEstimate: null });
    expect(s.tables.find((x) => x.name === 'invoices')!.rowEstimate).toBeNull();   // never analysed
  });

  it('catalog queries are schema-qualified', async () => {
    await as('project', `create function public.format_type(oid, int4) returns text language sql as $$ select 'fake'::text $$`);
    await as('admin', `alter role ${login.user} set search_path = public, pg_catalog`);
    try {
      const s = await readSchema(t.deps.config, login);
      expect(s.tables.find((x) => x.name === 'orders')!.columns[0]!.type).toBe('bigint');
    } finally {
      await as('admin', `alter role ${login.user} reset search_path`);
      await as('project', 'drop function public.format_type(oid, int4)');
    }
  });

  it('the schema stops at 1,000 relations and says so', async () => {
    await as('project', `create schema many; do $$ begin for i in 1..${SCHEMA_LIMIT + 5} loop execute format('create table many.t%s (a int)', i); end loop; end $$`);
    try {
      const s = await readSchema(t.deps.config, login);
      expect(s.truncated).toBe(true);
      expect(s.tables).toHaveLength(SCHEMA_LIMIT);
      expect(s.tables[0]!.schema).toBe('public');
    } finally {
      await as('project', 'drop schema many cascade');
    }
  });
});

describe('export', () => {
  it('export streams up to 100,000 rows as CSV', async () => {
    const { stream, columns } = await exportQuery(t.deps.config, login, await statement('select g, g * 2 as double from lots order by g'), { format: 'csv', timeoutMs: 60_000 });
    expect(columns.map((c) => c.name)).toEqual(['g', 'double']);
    const body = await text(stream);
    const lines = body.split('\r\n');
    expect(lines.at(-1)).toBe('');
    expect(lines).toHaveLength(100_002);
    expect(lines[0]).toBe('g,double');
    expect(lines[1]).toBe('1,2');
    expect(lines[100_000]).toBe('100000,200000');
  });

  it('export as JSON is an array of objects with text values', async () => {
    const { stream } = await exportQuery(t.deps.config, login, await statement("select id, customer, null::int as gone, id from orders where id <= 2 order by id"), { format: 'json', timeoutMs: 60_000 });
    expect(JSON.parse(await text(stream))).toEqual([
      { id: '1', customer: 'c1', gone: null, id_2: '1' },
      { id: '2', customer: 'c2', gone: null, id_2: '2' },
    ]);
  });

  it('export rejects before the first byte when the query fails', async () => {
    await expect(exportQuery(t.deps.config, login, await statement('select nope from orders'), { format: 'csv', timeoutMs: 60_000 }))
      .rejects.toMatchObject({ code: '42703' });
  });

  it('an export given up before its first byte is read closes its session', async () => {
    const open = async () => Number((await as('admin', "select count(*) n from pg_stat_activity where application_name = 'basalt-sql-export'", 'postgres')).rows[0].n);
    const allClosed = async () => {
      for (let i = 0; i < 100 && (await open()) > 0; i++) await new Promise((r) => setTimeout(r, 50));
      expect(await open()).toBe(0);
    };
    await allClosed();      // the exports before this one, read to their end
    const { stream } = await exportQuery(t.deps.config, login, await statement('select g from generate_series(1, 5000) g'), { format: 'csv', timeoutMs: 60_000 });
    expect(await open()).toBe(1);
    stream.destroy();
    await allClosed();
  });

  it('export runs in a read-only session', async () => {
    await expect(exportQuery(t.deps.config, login, await statement('select public.writes()'), { format: 'csv', timeoutMs: 60_000 }))
      .rejects.toMatchObject({ code: '25006' });
    expect((await as('admin', 'select count(*) n from seen')).rows[0].n).toBe('0');
  });
});
