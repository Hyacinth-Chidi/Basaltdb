import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectRow } from '../src/projects/repo.js';
import { analyzeSql, type Analysis } from '../src/sql/analyze.js';
import type { ProjectLogin } from '../src/sql/connect.js';
import { explain } from '../src/sql/explain.js';
import { estimateHits, guardHits } from '../src/sql/guard.js';
import { makeTestApp, type TestApp } from './helpers/app.js';

let t: TestApp;
let project: ProjectRow;
let login: ProjectLogin;

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ ...t.pg.endpoint, user: t.pg.user, password: t.pg.password, database: project.dbName });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
/** Runs setup SQL as the project role, so the tables are the project's own. */
async function asProject(sql: string): Promise<void> {
  const c = new pg.Client({ ...t.pg.endpoint, user: login.user, password: login.password, database: login.database });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}
async function estimates(text: string): Promise<Array<number | null>> {
  const analysis = await analyzeSql(text);
  return (await estimateHits(t.deps.config, login, analysis, guardHits(analysis, text, 18, false))).map((h) => h.estimate);
}
const analyzed = (text: string): Promise<Analysis> => analyzeSql(text);

beforeAll(async () => {
  t = await makeTestApp();
  const made = await t.projects.create({ name: 'sql-guard', majorVersion: 18, backupsEnabled: true, internetAccess: false }, { ip: '127.0.0.1' });
  project = made.project;
  login = { major: 18, database: project.dbName, user: project.roleName, password: made.password };
  await asProject(`
    create table orders (id int primary key, total int);
    insert into orders select g, g from generate_series(1, 500) g;
    analyze orders;
    create table never_analysed (a int);
    insert into never_analysed select g from generate_series(1, 120) g;
    create schema billing;
    create table billing.invoices (id int);
    insert into billing.invoices select g from generate_series(1, 30) g;
    analyze billing.invoices;`);
}, 180_000);
afterAll(async () => { await t?.close(); });

describe('estimates', () => {
  it('delete without where is estimated from EXPLAIN', async () => {
    const [e] = await estimates('delete from orders');
    expect(e).toBeGreaterThanOrEqual(450);
    expect(e).toBeLessThanOrEqual(550);
    const [u] = await estimates('with x as (update billing.invoices set id = id returning *) select * from x');
    expect(u).toBe(30);
  });

  it('truncate uses reltuples, or counts when the table was never analysed', async () => {
    expect(await estimates('truncate orders, never_analysed')).toEqual([500, 120]);
    expect(await estimates('drop table billing.invoices')).toEqual([30]);
    expect(await estimates('alter table orders drop column total')).toEqual([500]);
    expect(await admin((c) => c.query<{ n: string }>('select count(*) n from orders'))).toMatchObject({ rows: [{ n: '500' }] });
  });

  it('a table created earlier in the same run has no estimate (null)', async () => {
    expect(await estimates('create table fresh (a int); truncate fresh; delete from fresh')).toEqual([null, null]);
  });

  it('drop schema has no estimate', async () => {
    expect(await estimates('drop schema billing cascade')).toEqual([null]);
    expect(await admin((c) => c.query("select to_regnamespace('billing')::text n"))).toMatchObject({ rows: [{ n: 'billing' }] });
  });
});

describe('explain', () => {
  it('explain shows a plan for a select', async () => {
    const r = await explain(t.deps.config, login, await analyzed('select * from orders where id = 3'), 10_000);
    expect(r.error).toBeNull();
    expect(r.plan!.join('\n')).toMatch(/Index Scan|Seq Scan|Bitmap/);
  });

  it('explain of a DELETE in a read-only session shows a plan and deletes nothing', async () => {
    const r = await explain(t.deps.config, login, await analyzed('delete from orders'), 10_000);
    expect(r.plan![0]).toMatch(/^Delete on orders/);
    expect(await admin((c) => c.query<{ n: string }>('select count(*) n from orders'))).toMatchObject({ rows: [{ n: '500' }] });
  });

  it('explain refuses two statements', async () => {
    await expect(explain(t.deps.config, login, await analyzed('select 1; select 2'), 10_000)).rejects.toMatchObject({
      status: 400, code: 'not_explainable', message: 'Explain works on one SELECT, INSERT, UPDATE, DELETE or MERGE at a time.',
    });
    await expect(explain(t.deps.config, login, await analyzed('drop table orders'), 10_000)).rejects.toMatchObject({ code: 'not_explainable' });
  });

  it('an explain error points into the editor text', async () => {
    const text = "-- é\nselect totl from orders";
    const r = await explain(t.deps.config, login, await analyzed(text), 10_000);
    expect(r.plan).toBeNull();
    expect(r.error).toMatchObject({ kind: 'postgres', code: '42703', position: text.indexOf('totl') });
  });
});
