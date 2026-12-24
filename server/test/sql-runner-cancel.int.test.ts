import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectRow } from '../src/projects/repo.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { analyzeSql } from '../src/sql/analyze.js';
import type { ProjectLogin } from '../src/sql/connect.js';
import { MAX_RUNS_PER_PROJECT, signalSession, SqlRunner, type RunTarget } from '../src/sql/runner.js';
import { makeTestApp, type TestApp } from './helpers/app.js';

let t: TestApp;
let project: ProjectRow;
let login: ProjectLogin;
let pools: AdminPools;
let n = 0;

const target = (over: Partial<RunTarget> = {}): RunTarget =>
  ({ projectName: project.name, connectionLimit: project.connectionLimit, login, timeoutMs: 60_000, ...over });
async function start(r: SqlRunner, text: string, runId = `cancel-run-${++n}`, tg: RunTarget = target()) {
  return { runId, result: r.run(tg, { runId, text, readOnly: false, analysis: await analyzeSql(text) }) };
}
async function until(cond: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(50);
  }
}
/** A session as the project role that is not a Basalt run (its application_name differs). */
async function otherSession(): Promise<pg.Client> {
  const c = new pg.Client({ ...t.pg.endpoint, user: login.user, password: login.password, database: login.database, application_name: 'the-app' });
  await c.connect();
  return c;
}
async function runningSleeps(): Promise<number> {
  const c = new pg.Client({ ...t.pg.endpoint, user: t.pg.user, password: t.pg.password, database: 'postgres' });
  await c.connect();
  try {
    const { rows } = await c.query<{ n: string }>(`select count(*) n from pg_stat_activity where usename = $1 and query like '%pg_sleep%' and state = 'active'`, [login.user]);
    return Number(rows[0]!.n);
  } finally { await c.end(); }
}

beforeAll(async () => {
  t = await makeTestApp();
  const made = await t.projects.create({ name: 'sql-cancel', majorVersion: 18, backupsEnabled: true, internetAccess: false }, { ip: '127.0.0.1' });
  project = made.project;
  login = { major: 18, database: project.dbName, user: project.roleName, password: made.password };
  pools = new AdminPools(t.deps.config);
}, 180_000);
afterAll(async () => {
  await pools?.closeAll();
  await t?.close();
});

describe('cancel', () => {
  it('cancel stops a running pg_sleep and the result says Cancelled', async () => {
    const r = new SqlRunner({ config: t.deps.config, pools });
    const { runId, result } = await start(r, 'select pg_sleep(30)');
    await until(async () => (await runningSleeps()) === 1);
    const began = Date.now();
    expect(await r.cancel(project.name, runId)).toBe(true);
    const res = await result;
    expect(Date.now() - began).toBeLessThan(3000);
    expect(res.status).toBe('cancelled');
    expect(res.error).toMatchObject({ kind: 'cancelled', message: 'Cancelled.' });
    expect(r.activeCount(project.name)).toBe(0);
  });

  it('a cancel sent the moment the session opens still stops the query', async () => {
    const r = new SqlRunner({ config: t.deps.config, pools });
    const { runId, result } = await start(r, 'select pg_sleep(30)');
    const c = new pg.Client({ ...t.pg.endpoint, user: t.pg.user, password: t.pg.password, database: 'postgres' });
    await c.connect();
    try {
      for (;;) {   // no sleep: catch the session before (or just as) its statement reaches Postgres
        const { rows } = await c.query<{ n: string }>('select count(*) n from pg_stat_activity where application_name = $1', [`basalt-sql-${runId}`]);
        if (rows[0]!.n === '1') break;
      }
    } finally { await c.end(); }
    const began = Date.now();
    await r.cancel(project.name, runId);
    expect((await result).status).toBe('cancelled');
    expect(Date.now() - began).toBeLessThan(3000);
  });

  it('cancel after the run finished cancels nothing', async () => {
    const r = new SqlRunner({ config: t.deps.config, pools });
    const done = await start(r, 'select 1');
    expect((await done.result).status).toBe('ok');
    const other = await otherSession();
    try {
      const sleeping = other.query('select pg_sleep(2)');
      await until(async () => (await runningSleeps()) === 1);
      expect(await r.cancel(project.name, done.runId)).toBe(false);
      await expect(sleeping).resolves.toBeDefined();
    } finally { await other.end(); }
  });

  it('cancel matches pid, start time and role', async () => {
    const other = await otherSession();
    try {
      const pid = (other as unknown as { processID: number }).processID;
      const sleeping = other.query('select pg_sleep(2)');
      await until(async () => (await runningSleeps()) === 1);
      // The pid is right but the session isn't the run's: a reused pid must not be cancelled.
      const { rows: [me] } = await pools.get(18).query<{ s: string }>("select extract(epoch from backend_start)::text s from pg_stat_activity where pid = $1", [pid]);
      expect(await signalSession(pools.get(18), { pid, startedAt: '1700000000.123456', role: login.user }, 'cancel')).toBe(false);
      expect(await signalSession(pools.get(18), { pid, startedAt: me!.s, role: 'someone_else' }, 'terminate')).toBe(false);
      await expect(sleeping).resolves.toBeDefined();
      expect(await signalSession(pools.get(18), { pid, startedAt: me!.s, role: login.user }, 'cancel')).toBe(true);
    } finally { await other.end(); }
  });
});

describe('time limit', () => {
  it('the time limit stops the whole run', async () => {
    const r = new SqlRunner({ config: t.deps.config, pools });
    const began = Date.now();
    const { result } = await start(r, 'select pg_sleep(1); select pg_sleep(1); select pg_sleep(1)', undefined, target({ timeoutMs: 2000 }));
    const res = await result;
    expect(Date.now() - began).toBeLessThan(3500);
    expect(res.status).toBe('timeout');
    expect(res.statements.length).toBeLessThanOrEqual(2);
    expect(res.rolledBack).toBe(true);
    expect(res.error).toMatchObject({
      kind: 'timeout', message: "Stopped after 2 s, the project's query time limit.", hint: "Change the limit in sql-cancel's Settings.",
    });
  });
});

describe('limits', () => {
  it('a fourth run in the same project is refused', async () => {
    const r = new SqlRunner({ config: t.deps.config, pools });
    const runs = await Promise.all([1, 2, 3].map(() => start(r, 'select pg_sleep(20)')));
    expect(r.activeCount(project.name)).toBe(MAX_RUNS_PER_PROJECT);
    await expect(start(r, 'select 1').then((x) => x.result)).rejects.toMatchObject({
      status: 409, code: 'too_many_runs', message: '3 queries are already running in sql-cancel. Wait for one to finish, or cancel it.',
    });
    await expect(start(r, 'select 1', runs[0]!.runId).then((x) => x.result)).rejects.toMatchObject({ status: 409, code: 'busy' });
    await until(async () => (await runningSleeps()) === 3);
    for (const x of runs) await r.cancel(project.name, x.runId);
    for (const x of runs) expect((await x.result).status).toBe('cancelled');
  });

  it('stop cancels active runs and refuses new ones', async () => {
    const r = new SqlRunner({ config: t.deps.config, pools });
    const { result } = await start(r, 'select pg_sleep(30)');
    await until(async () => (await runningSleeps()) === 1);
    await r.stop();
    expect((await result).status).toBe('cancelled');
    await expect(start(r, 'select 1').then((x) => x.result)).rejects.toMatchObject({ status: 503, message: 'Basaltdb is shutting down.' });
  });
});
