import { setTimeout as sleep } from 'node:timers/promises';
import v8 from 'node:v8';
import vm from 'node:vm';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqlRunResult } from '@basalt/shared';
import type { ProjectRow } from '../src/projects/repo.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { analyzeSql } from '../src/sql/analyze.js';
import { connectAsProject, extendedQuery, type ProjectLogin } from '../src/sql/connect.js';
import { explain } from '../src/sql/explain.js';
import { exportQuery } from '../src/sql/export.js';
import { QueryHistoryRepo } from '../src/sql/repo.js';
import { wireOf } from '../src/sql/rows-query.js';
import { GRID_ROWS, SqlRunner, type RunTarget } from '../src/sql/runner.js';
import { makeTestApp, type TestApp } from './helpers/app.js';

// Things a real or a hacked database can do to a query that must never take the dashboard down, hang, or be misreported.

let t: TestApp;
let project: ProjectRow;
let login: ProjectLogin;
let pools: AdminPools;
let n = 0;
const MB = 1024 * 1024;

v8.setFlagsFromString('--expose-gc');
const gc = vm.runInNewContext('gc') as () => void;
/** Memory still held after a collection: JavaScript values plus the buffers outside the heap. */
const held = (): number => { gc(); const m = process.memoryUsage(); return m.heapUsed + m.external; };

const session = { applicationName: 'basalt-sql-hard-case', statementTimeoutMs: 20_000, lockTimeoutMs: 1000 };
const target = (over: Partial<RunTarget> = {}): RunTarget =>
  ({ projectName: project.name, connectionLimit: project.connectionLimit, login, timeoutMs: 20_000, ...over });
const runner = (haltMs?: number) => new SqlRunner({ config: t.deps.config, pools, ...(haltMs === undefined ? {} : { haltMs }) });
async function run(text: string, o: { readOnly?: boolean; r?: SqlRunner; runId?: string; target?: RunTarget } = {}): Promise<SqlRunResult> {
  return (o.r ?? runner()).run(o.target ?? target(), {
    runId: o.runId ?? `hard-run-${++n}`, text, readOnly: o.readOnly ?? false, analysis: await analyzeSql(text),
  });
}
async function admin<T extends pg.QueryResultRow>(sql: string, values: unknown[] = []): Promise<T[]> {
  const c = new pg.Client({ ...t.pg.endpoint, user: t.pg.user, password: t.pg.password, database: project.dbName });
  await c.connect();
  try { return (await c.query<T>(sql, values)).rows; } finally { await c.end(); }
}
const count = async (table: string) => Number((await admin<{ n: string }>(`select count(*) n from ${table}`))[0]!.n);
const sessions = async () => Number((await admin<{ n: string }>('select count(*) n from pg_stat_activity where usename = $1', [project.roleName]))[0]!.n);
async function until(cond: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(50);
  }
}
async function one(sql: string) {
  const a = await analyzeSql(sql);
  if (!a.ok) throw new Error(a.message);
  return a.statements[0]!;
}

beforeAll(async () => {
  t = await makeTestApp();
  const made = await t.projects.create({ name: 'sql-hard', majorVersion: 18, backupsEnabled: true, internetAccess: false }, { ip: '127.0.0.1' });
  project = made.project;
  login = { major: 18, database: project.dbName, user: project.roleName, password: made.password };
  pools = new AdminPools(t.deps.config);
  await run(`create table t (a int); create table log (a int);
    create table parent (id int primary key);
    create table child (parent_id int references parent (id) deferrable initially deferred);
    create function note(i int) returns int language sql as $$ insert into log values (i) returning a $$;`);
}, 180_000);
afterAll(async () => {
  await pools?.closeAll();
  await t?.close();
});
beforeEach(async () => {
  await run('truncate t, log, parent cascade; insert into t values (1), (2), (3); insert into parent values (1); insert into child values (1)');
});

describe('COPY through the client', () => {
  it('is refused in words, before anything reaches Postgres', async () => {
    for (const [sql, readOnly] of [['copy t to stdout', false], ['copy (select 1) to stdout with csv header', true], ['copy t from stdin', false]] as const) {
      await expect(run(sql, { readOnly })).rejects.toMatchObject({ status: 400, code: 'copy_stream' });
    }
  });

  it('ends cleanly even when it does reach a session', async () => {
    const c = await connectAsProject(t.deps.config, login, session);
    try {
      expect(await extendedQuery(c, 'copy t to stdout')).toEqual([]);
      await expect(extendedQuery(c, 'copy t from stdin')).rejects.toMatchObject({ code: '57014' });
      expect(await extendedQuery(c, 'select 1')).toEqual([['1']]);
    } finally { await c.end(); }
  }, 15_000);
});

describe('a commit that fails', () => {
  it('one statement breaking a deferred constraint is an error, not a run that never ends', async () => {
    const r = runner();
    const res = await run('delete from parent where id = 1', { r });
    expect(res.status).toBe('error');
    expect(res.error).toMatchObject({ kind: 'postgres', code: '23503' });
    expect(r.activeCount(project.name)).toBe(0);
    expect(await count('parent')).toBe(1);
  }, 15_000);

  it('is an error for a statement whose rows were cut short, too', async () => {
    const res = await run('insert into child select g from generate_series(2, 3000) g returning parent_id');
    expect(res.status).toBe('error');
    expect(res.error).toMatchObject({ code: '23503' });
    expect(await count('child')).toBe(1);
  }, 15_000);

  it('COMMIT AND CHAIN leaves a transaction open: what follows is rolled back and said so', async () => {
    const res = await run('begin; insert into t values (4); commit and chain; insert into t values (5)');
    expect(res.status).toBe('ok');
    expect(res.rolledBack).toBe(true);
    expect(res.notices).toContainEqual(expect.stringContaining('rolled back'));
    expect((await admin<{ a: number }>('select a from t where a > 3')).map((x) => x.a)).toEqual([4]);
  });
});

describe('memory', () => {
  it('cut cells do not keep the whole values alive', async () => {
    const before = held();
    const res = await run("select repeat('x', 1000000) as big from generate_series(1, 300)");
    expect(res.rows!.rows).toHaveLength(300);
    expect(held() - before).toBeLessThan(40 * MB);
  }, 30_000);

  it('one value over 64 MB is refused, and the session is closed', async () => {
    const res = await run("select repeat('x', 100000000) as huge");
    expect(res.status).toBe('error');
    expect(res.error!.message).toMatch(/too large/);
    await until(async () => (await sessions()) === 0);
  }, 30_000);

  it('an error as long as a book is cut', async () => {
    const res = await run("do $$ begin raise exception using message = repeat('m', 1000000), detail = repeat('d', 1000000), hint = repeat('h', 1000000); end $$");
    expect(res.status).toBe('error');
    for (const text of [res.error!.message, res.error!.detail!, res.error!.hint!]) expect(text.length).toBeLessThanOrEqual(10_000);
  });

  it('an export of wide rows waits for its reader instead of filling the memory', async () => {
    const before = held();
    let peak = 0;
    // The first 20 rows are small, so nothing in them says how wide the rest is.
    const { stream } = await exportQuery(t.deps.config, login,
      await one("select g, case when g <= 20 then 'small' else repeat('x', 2000000) end from generate_series(1, 200) g"), { format: 'csv', timeoutMs: 20_000 });
    let bytes = 0;
    let chunks = 0;
    for await (const chunk of stream) {
      bytes += (chunk as string).length;
      // A reader that stops for a while: time enough for Postgres to send all 360 MB, if it is let.
      if (++chunks === 5) { await sleep(3000); peak = held() - before; }
    }
    expect(bytes).toBeGreaterThan(180 * 2_000_000);
    expect(peak).toBeLessThan(80 * MB);
  }, 60_000);
});

describe('text the server could read differently from the checker', () => {
  it('a role with standard_conforming_strings off still gets it on', async () => {
    await admin(`alter role ${project.roleName} set standard_conforming_strings = off`);
    try {
      const res = await run("select 'a\\' as x");
      expect(res.rows!.rows).toEqual([['a\\']]);
    } finally { await admin(`alter role ${project.roleName} reset standard_conforming_strings`); }
  });

  it('a run that turns it off stops before the next statement', async () => {
    for (const off of ['set standard_conforming_strings = off', "select set_config('standard_conforming_strings', 'off', false)", "set client_encoding = 'SJIS'"]) {
      const res = await run(`${off}; update t set a = 9 where '\\' = ' -- '`);
      expect([off, res.status, res.statements.length]).toEqual([off, 'error', 1]);
      expect(res.error!.message).toMatch(/can’t check/);
    }
    expect((await admin<{ a: number }>('select a from t order by a')).map((x) => x.a)).toEqual([1, 2, 3]);
  });
});

describe('sessions that end or are held up', () => {
  it('a download slower than the time limit still finishes: the limit counts the query, not the reader', async () => {
    const { stream } = await exportQuery(t.deps.config, login, await one("select g, repeat('x', 1000) from generate_series(1, 20000) g"), { format: 'csv', timeoutMs: 1000 });
    let lines = 0;
    let slept = false;
    for await (const chunk of stream) {
      lines += (chunk as string).split('\r\n').length - 1;
      if (!slept) { slept = true; await sleep(2500); }
    }
    expect(lines).toBe(20_001);
    await until(async () => (await sessions()) === 0);
  }, 30_000);

  it('the time limit still stops an export whose query is slow', async () => {
    const { stream } = await exportQuery(t.deps.config, login, await one("select repeat('x', 9000), pg_sleep(0.0005) from generate_series(1, 100000)"), { format: 'csv', timeoutMs: 1000 });
    const began = Date.now();
    await expect((async () => { for await (const _ of stream) { /* read on */ } })()).rejects.toThrow(/time limit|statement timeout/);
    expect(Date.now() - began).toBeLessThan(6000);
    await until(async () => (await sessions()) === 0);
  }, 30_000);

  it('text Postgres reads as two commands is refused whole', async () => {
    const c = await connectAsProject(t.deps.config, login, session);
    try {
      await c.query('set standard_conforming_strings = off');
      await expect(extendedQuery(c, "select 'x\\''; delete from t; --'")).rejects.toMatchObject({ code: '42601' });
    } finally {
      await c.end();
    }
  });

  it('a download nobody reads ends after the longest one allowed', async () => {
    const { stream } = await exportQuery(t.deps.config, login, await one("select repeat('x', 1000) from generate_series(1, 90000)"), { format: 'csv', timeoutMs: 20_000, maxMs: 700 });
    const failed = new Promise<Error>((resolve) => stream.on('error', resolve));
    stream.once('readable', () => {});
    expect((await failed).message).toMatch(/took longer/);
    await until(async () => (await sessions()) === 0);
  }, 30_000);

  it('Explain and export end with an error when their session is terminated', async () => {
    await run("create or replace function slow_plan() returns int language plpgsql immutable as $$ begin perform pg_sleep(15); return 1; end $$");
    const planning = explain(t.deps.config, login, await analyzeSql('select slow_plan()'), 20_000);
    await until(async () => (await sessions()) === 1);
    await sleep(200);
    await admin('select pg_terminate_backend(pid) from pg_stat_activity where usename = $1', [project.roleName]);
    expect((await planning).error).not.toBeNull();

    const exporting = exportQuery(t.deps.config, login, await one('select pg_sleep(15)'), { format: 'csv', timeoutMs: 20_000 });
    const failed = expect(exporting).rejects.toBeDefined();
    await until(async () => (await sessions()) === 1);
    await sleep(200);
    await admin('select pg_terminate_backend(pid) from pg_stat_activity where usename = $1', [project.roleName]);
    await failed;
  }, 30_000);

  it('cancel works after the run changed its application_name', async () => {
    const r = runner();
    const running = run("set application_name = 'backfill'; select pg_sleep(15)", { r, runId: 'renamed-run-1' });
    await until(async () => (await admin("select 1 from pg_stat_activity where application_name = 'backfill' and query like '%pg_sleep%'")).length === 1);
    const began = Date.now();
    expect(await r.cancel(project.name, 'renamed-run-1')).toBe(true);
    expect((await running).status).toBe('cancelled');
    expect(Date.now() - began).toBeLessThan(3000);
  }, 30_000);

  it('a function that swallows every cancel is ended anyway, and its slot is free again', async () => {
    await run(`create or replace function stubborn() returns void language plpgsql as $$
      begin loop begin perform pg_sleep(1); exception when query_canceled then null; end; end loop; end $$`);
    const r = runner(1000);
    const running = run('select stubborn()', { r, runId: 'stubborn-run-1' });
    await until(async () => (await sessions()) === 1);
    await sleep(200);
    await r.cancel(project.name, 'stubborn-run-1');
    const began = Date.now();
    expect((await running).status).toBe('cancelled');
    expect(Date.now() - began).toBeLessThan(5000);
    expect(r.activeCount(project.name)).toBe(0);
    await until(async () => (await sessions()) === 0);
  }, 30_000);
});

describe('what the owner is told', () => {
  it('a SELECT that calls a function per row says it stopped after the rows shown', async () => {
    const res = await run('select note(g) from generate_series(1, 5000) g');
    expect(res.rows!.rows).toHaveLength(GRID_ROWS);
    expect(await count('log')).toBeLessThan(5000);
    expect(res.notices).toContainEqual(expect.stringMatching(/stopped after .*1,000 rows/i));
    // Nothing to warn about: no function, or nothing can change.
    expect((await run('select g from generate_series(1, 5000) g', { readOnly: true })).notices).toEqual([]);
    expect((await run('select a.a from t a, t b, t c, t d, t e, t f, t g, t h')).notices).toEqual([]);
  });

  it('a lost connection says the outcome is unknown only where it is', async () => {
    const query = pg.Client.prototype.query as (...args: unknown[]) => unknown;
    /** Cuts the connection as the statement containing `text` is sent. */
    const losing = async (text: string, sql: string) => {
      const spy = vi.spyOn(pg.Client.prototype, 'query').mockImplementation(function (this: pg.Client, ...args: unknown[]) {
        const sent = typeof args[0] === 'string' ? args[0] : (args[0] as { text?: string }).text;
        const out = query.apply(this, args);
        if (sent?.trim() === text) wireOf(this).stream.destroy();
        return out;
      } as never);
      try { return await run(sql); } finally { spy.mockRestore(); }
    };
    const unknown = expect.stringMatching(/may or may not have been kept/);

    const single = await losing('insert into log values (1)', 'insert into log values (1)');
    expect(single).toMatchObject({ status: 'error', rolledBack: false, error: { hint: unknown } });
    // Several statements commit at the end, so before that nothing can have been kept.
    const early = await losing('insert into log values (3)', 'insert into log values (2); insert into log values (3)');
    expect(early).toMatchObject({ status: 'error', rolledBack: true, error: { hint: null } });
    const late = await losing('commit', 'insert into log values (4); insert into log values (5)');
    expect(late).toMatchObject({ status: 'error', rolledBack: false, error: { hint: unknown } });
    const own = await losing('commit', 'begin; insert into log values (6); commit');
    expect(own).toMatchObject({ status: 'error', rolledBack: false, error: { hint: unknown } });
  });

  it('a run that was kept is reported, even when its history entry can’t be written', async () => {
    const add = vi.spyOn(QueryHistoryRepo.prototype, 'add').mockRejectedValueOnce(new Error('disk full'));
    try {
      const res = await t.deps.sql.run(project.name, { runId: 'history-fails-1', sql: 'insert into t values (4)', readOnly: false }, { ip: '127.0.0.1' });
      expect(res.status).toBe('ok');
      expect(await count('t')).toBe(4);
    } finally { add.mockRestore(); }
  });
});
