import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { SqlRunResult } from '@basalt/shared';
import type { ProjectRow } from '../src/projects/repo.js';
import { analyzeSql } from '../src/sql/analyze.js';
import type { ProjectLogin } from '../src/sql/connect.js';
import { CELL_CHARS, GRID_ROWS, SqlRunner, type RunInput, type RunTarget } from '../src/sql/runner.js';
import { makeTestApp, type TestApp } from './helpers/app.js';

let t: TestApp;
let project: ProjectRow;
let login: ProjectLogin;
let runner: SqlRunner;
let n = 0;

async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ ...t.pg.endpoint, user: t.pg.user, password: t.pg.password, database: project.dbName });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}
const count = async (table: string) =>
  Number((await admin((c) => c.query<{ n: string }>(`select count(*) n from ${table}`))).rows[0]!.n);
const exists = async (table: string) =>
  (await admin((c) => c.query<{ r: string | null }>(`select to_regclass($1)::text r`, [table]))).rows[0]!.r !== null;

const target = (over: Partial<RunTarget> = {}): RunTarget =>
  ({ projectName: project.name, connectionLimit: project.connectionLimit, login, timeoutMs: 60_000, ...over });
async function input(text: string, readOnly = false): Promise<RunInput> {
  return { runId: `run-test-${++n}`, text, readOnly, analysis: await analyzeSql(text) };
}
async function run(text: string, readOnly = false, r: SqlRunner = runner, tg: RunTarget = target()): Promise<SqlRunResult> {
  return r.run(tg, await input(text, readOnly));
}

beforeAll(async () => {
  t = await makeTestApp();
  const made = await t.projects.create({ name: 'sql-runner', majorVersion: 18, backupsEnabled: true, internetAccess: false }, { ip: '127.0.0.1' });
  project = made.project;
  login = { major: 18, database: project.dbName, user: project.roleName, password: made.password };
  runner = new SqlRunner({ config: t.deps.config, pools: new (await import('../src/servers/admin-pools.js')).AdminPools(t.deps.config) });
}, 180_000);
afterAll(async () => { await t?.close(); });

beforeEach(async () => {
  await run('drop table if exists t; create table t (a int); insert into t values (1), (2), (3)');
});

describe('results', () => {
  it('a select returns typed columns, text values and the row count', async () => {
    const r = await run("select 1::int8 as a, 'x'::text as b, null::numeric as c");
    expect(r.status).toBe('ok');
    expect(r.rows!.columns).toEqual([{ name: 'a', type: 'bigint' }, { name: 'b', type: 'text' }, { name: 'c', type: 'numeric' }]);
    expect(r.rows!.rows).toEqual([['1', 'x', null]]);
    expect(r.statements).toEqual([expect.objectContaining({ index: 0, command: 'SELECT', rowCount: 1 })]);
    expect(r.exportable).toBe(true);
    expect(r.rolledBack).toBe(false);
  });

  it('several statements: the grid shows the last row-returning one and each statement is listed', async () => {
    const text = 'select 1 as first; insert into t values (4); select a from t order by a; update t set a = a where a = 4';
    const r = await run(text);
    expect(r.status).toBe('ok');
    expect(r.rows!.statementIndex).toBe(2);
    expect(r.rows!.rows).toEqual([['1'], ['2'], ['3'], ['4']]);
    expect(r.statements.map((s) => [s.command, s.rowCount])).toEqual([['SELECT', 1], ['INSERT', 1], ['SELECT', 4], ['UPDATE', 1]]);
    expect(r.statements[2]!.offset).toBe(text.indexOf('select a'));
    expect(r.exportable).toBe(false);
  });

  it('several statements are all-or-nothing', async () => {
    const r = await run('create table t2 (a int); insert into t2 values (1); select 1/0');
    expect(r.status).toBe('error');
    expect(r.rolledBack).toBe(true);
    expect(r.error).toMatchObject({ kind: 'postgres', code: '22012', statementIndex: 2 });
    expect(r.rows).toBeNull();
    expect(await exists('t2')).toBe(false);
  });

  it('a single VACUUM runs', async () => {
    const r = await run('vacuum t');
    expect(r.status).toBe('ok');
    expect(r.statements[0]!.command).toBe('VACUUM');
  });

  it('a run with its own BEGIN and COMMIT keeps its changes', async () => {
    const r = await run('begin; insert into t values (10); commit');
    expect(r.status).toBe('ok');
    expect(r.rolledBack).toBe(false);
    expect(await count('t')).toBe(4);
  });

  it('an unclosed BEGIN is rolled back and says so', async () => {
    const r = await run('begin; insert into t values (10)');
    expect(r.status).toBe('ok');
    expect(r.rolledBack).toBe(true);
    expect(r.notices).toContain('The run ended inside a transaction with no COMMIT, so what ran in that transaction was rolled back.');
    expect(await count('t')).toBe(3);
  });

  it('notices are collected', async () => {
    const r = await run("do $$ begin raise notice 'hello %', 1; end $$");
    expect(r.notices).toEqual(['NOTICE: hello 1']);
  });
});

describe('read-only', () => {
  it('read-only: a select works and nothing persists', async () => {
    const r = await run('select count(*) from t', true);
    expect(r.status).toBe('ok');
    expect(r.rows!.rows).toEqual([['3']]);
    expect(r.rolledBack).toBe(false);
  });

  it('read-only: none of these escapes changes data', async () => {
    await admin((c) => c.query(`create or replace function public.sneaky() returns int language plpgsql as $$ begin insert into t values (99); return 1; end $$; alter function public.sneaky() owner to ${project.roleName}`));
    const update = await run('update t set a = 0', true);
    expect(update.error).toMatchObject({ kind: 'read_only', message: 'Not changed: this tab is read-only', hint: 'Switch the tab to Read & write to change data.' });
    expect(update.error!.detail).toMatch(/read-only transaction/);
    for (const text of [
      'set transaction_read_only = off; update t set a = 0',
      'set session characteristics as transaction read write; update t set a = 0',
      'select public.sneaky()',
    ]) {
      const r = await run(text, true);
      expect(r.status, text).toBe('error');
    }
    await expect(run('commit; delete from t', true)).rejects.toMatchObject({ status: 400, code: 'transaction_control' });
    expect(await count('t')).toBe(3);
    expect((await admin((c) => c.query<{ a: number }>('select a from t order by a'))).rows.map((x) => x.a)).toEqual([1, 2, 3]);
  });
});

describe('errors', () => {
  it('text the server would read as two statements is not run', async () => {
    const text = "SET standard_conforming_strings = off; SELECT 'x\\''; DELETE FROM t; --'";
    const a = await analyzeSql(text);
    expect(a.ok && a.statements.length).toBe(2);
    expect(a.ok && a.statements.flatMap((s) => s.guard)).toEqual([]);
    const r = await run(text);
    expect(r.status).toBe('error');
    expect(r.error!.message).toMatch(/can’t check/);
    expect(r.rolledBack).toBe(true);
    expect(await count('t')).toBe(3);
  });

  it("an error position after 'é' points at the right character", async () => {
    const text = "select 'é'; select totl from t";
    const r = await run(text);
    expect(r.error).toMatchObject({ code: '42703', statementIndex: 1, position: text.indexOf('totl') });
  });

  it('a lock wait gives up after the lock timeout with the lock hint', async () => {
    const quick = new SqlRunner({ config: t.deps.config, pools: new (await import('../src/servers/admin-pools.js')).AdminPools(t.deps.config), lockTimeoutMs: 1000 });
    const holder = new pg.Client({ ...t.pg.endpoint, user: t.pg.user, password: t.pg.password, database: project.dbName });
    await holder.connect();
    try {
      await holder.query('begin; lock table t in access exclusive mode');
      const started = Date.now();
      const r = await run('select * from t', false, quick);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(r.error).toMatchObject({ code: '55P03' });
      expect(r.error!.hint).toBe("Another session holds a lock on this table. Basaltdb gives up after 10 s so your app isn't kept waiting; try again at a quieter time.");
    } finally {
      await holder.query('rollback');
      await holder.end();
    }
  });

  it('a wrong stored password is a login error, not a throw', async () => {
    const r = await run('select 1', false, runner, target({ login: { ...login, password: 'wrong' } }));
    expect(r.status).toBe('error');
    expect(r.error!.kind).toBe('login');
    expect(r.error!.message).toMatch(/Reset password in sql-runner's Settings/);
    expect(r.error!.message).not.toContain('wrong');
  });
});

describe('huge results', () => {
  it('ten million rows return 1,000 and close the cursor', async () => {
    const started = Date.now();
    const r = await run('select g from generate_series(1, 10000000) g');
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.rows!.rows).toHaveLength(GRID_ROWS);
    expect(r.rows!.truncated).toBe(true);
    expect(r.statements[0]!.rowCount).toBeNull();
    const left = await admin((c) => c.query<{ n: string }>('select count(*) n from pg_stat_activity where usename = $1', [project.roleName]));
    expect(left.rows[0]!.n).toBe('0');
  });

  it('the row count is the whole result, however many reads it took', async () => {
    // Postgres reports each read of a cursor on its own; 20 and 220 rows end exactly on a read, so its last count is 0.
    for (const n of [0, 19, 20, 21, 220, 730, GRID_ROWS]) {
      const r = await run(`select g from generate_series(1, ${n}) g`);
      expect([n, r.rows!.rows.length, r.statements[0]!.rowCount, r.rows!.truncated]).toEqual([n, n, n, false]);
    }
    const inserted = await run('insert into t select generate_series(1, 300) returning a');
    expect([inserted.rows!.rows.length, inserted.statements[0]!.rowCount]).toEqual([300, 300]);
    // No rows to count: these still say what they did, not how many.
    const shown = await run('show work_mem');
    expect([shown.rows!.rows.length, shown.statements[0]!.rowCount]).toEqual([1, null]);
  });

  it('a 50 MB value is cut to 10,000 characters', async () => {
    const r = await run("select repeat('x', 50000000) as big");
    expect(r.rows!.rows[0]![0]!.length).toBe(CELL_CHARS);
    expect(r.rows!.cellsCut).toBe(true);
    expect(r.rows!.truncated).toBe(false);
  });

  it('the result budget stops collecting rows', async () => {
    const r = await run("select repeat('x', 9000) from generate_series(1, 1000)");
    expect(r.rows!.truncated).toBe(true);
    expect(r.rows!.rows.length).toBeGreaterThanOrEqual(440);
    expect(r.rows!.rows.length).toBeLessThanOrEqual(445);
  });
});
