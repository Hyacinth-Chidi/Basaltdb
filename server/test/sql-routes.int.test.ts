import { setTimeout as sleep } from 'node:timers/promises';
import pg from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { GuardReport, SqlHistoryPage, SqlRunResult } from '@basalt/shared';
import type { ProjectRow } from '../src/projects/repo.js';
import { SqlService } from '../src/sql/service.js';
import { makeTestApp, type AdminSession, type TestApp } from './helpers/app.js';

let t: TestApp;
let s: AdminSession;
let project: ProjectRow;
let password: string;
let n = 0;
const base = '/api/projects/sql-routes/sql';

async function asProject<T extends pg.QueryResultRow>(sql: string): Promise<pg.QueryResult<T>> {
  const c = new pg.Client({ ...t.pg.endpoint, user: project.roleName, password, database: project.dbName });
  await c.connect();
  try { return await c.query<T>(sql); } finally { await c.end(); }
}
async function meta<T extends pg.QueryResultRow>(sql: string, params: unknown[] = []): Promise<T[]> {
  return (await t.deps.meta.query<T>(sql, params)).rows;
}
const runBody = (sql: string, extra: Record<string, unknown> = {}) => ({ runId: `route-run-${++n}`, sql, readOnly: false, ...extra });
function post(path: string, payload: unknown) {
  return t.app.inject({ method: 'POST', url: `${base}${path}`, headers: s.headers, payload: payload as object });
}
async function roleSessions(app?: string): Promise<number> {
  const rows = await meta<{ n: string }>(
    `select count(*) n from pg_stat_activity where usename = $1 and ($2::text is null or application_name = $2)`, [project.roleName, app ?? null]);
  return Number(rows[0]!.n);
}
async function until(cond: () => Promise<boolean>, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await sleep(25);
  }
}

beforeAll(async () => {
  t = await makeTestApp();
  await t.app.ready();
  s = await t.adminSession();
  const made = await t.projects.create({ name: 'sql-routes', majorVersion: 18, backupsEnabled: true, internetAccess: false }, { ip: '127.0.0.1' });
  project = made.project;
  password = made.password;
}, 180_000);
afterAll(async () => { await t?.close(); });
beforeEach(async () => {
  await asProject('drop table if exists t; create table t (a int); insert into t select g from generate_series(1, 40) g; analyze t');
});

describe('run', () => {
  it('run returns rows and writes history', async () => {
    const res = await post('/run', runBody('select 1 as one'));
    expect(res.statusCode).toBe(200);
    const body = res.json<SqlRunResult>();
    expect(body).toMatchObject({ status: 'ok', statementCount: 1, rows: { columns: [{ name: 'one', type: 'int' }], rows: [['1']] } });
    const h = await t.app.inject({ method: 'GET', url: `${base}/history?limit=1`, headers: s.headers });
    expect(h.json<SqlHistoryPage>().entries[0]).toMatchObject({ sql: 'select 1 as one', status: 'ok', rowCount: 1, readOnly: false });
  });

  it('a Read & write run is audited before it runs, with the SQL cut to 2,048 bytes', async () => {
    const long = `select '${'é'.repeat(1500)}' / 0`;
    const res = await post('/run', runBody(long));
    expect(res.json<SqlRunResult>().status).toBe('error');
    const [row] = await meta<{ target: string; detail: { statements: number; sql: string } }>(
      "select target, detail from audit_log where action = 'sql.run' order by id desc limit 1");
    expect(row!.target).toBe('sql-routes');
    expect(row!.detail.statements).toBe(1);
    expect(Buffer.byteLength(row!.detail.sql)).toBeLessThanOrEqual(2048);
    expect(long.startsWith(row!.detail.sql)).toBe(true);
  });

  it('a read-only run is not audited', async () => {
    const before = await meta<{ n: string }>("select count(*) n from audit_log where action = 'sql.run'");
    expect((await post('/run', runBody('select 2', { readOnly: true }))).json<SqlRunResult>().status).toBe('ok');
    const after = await meta<{ n: string }>("select count(*) n from audit_log where action = 'sql.run'");
    expect(after[0]!.n).toBe(before[0]!.n);
  });

  it('empty text is refused', async () => {
    const res = await post('/run', runBody('  -- nothing\n'));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'empty', message: "There's nothing to run." });
  });
});

describe('guard', () => {
  it('a guarded query answers 409 with the guard report and runs nothing', async () => {
    const histBefore = await meta<{ n: string }>('select count(*) n from query_history');
    const res = await post('/run', runBody('delete from t'));
    expect(res.statusCode).toBe(409);
    const body = res.json<{ error: string; message: string; guard: GuardReport }>();
    expect(body.error).toBe('needs_confirmation');
    expect(body.message).toBe('This query could remove data. Type the project name to run it.');
    expect(body.guard.latestBackupAt).toBeNull();
    expect(body.guard.hits).toEqual([{ statementIndex: 0, kind: 'delete_all', text: 'delete from t', target: 't', objectType: null, estimate: 40 }]);
    expect((await asProject<{ n: string }>('select count(*) n from t')).rows[0]!.n).toBe('40');
    expect((await meta<{ n: string }>('select count(*) n from query_history'))[0]!.n).toBe(histBefore[0]!.n);
  });

  it('the typed name runs it and audits the override', async () => {
    const res = await post('/run', runBody('delete from t', { confirmName: 'sql-routes' }));
    expect(res.json<SqlRunResult>()).toMatchObject({ status: 'ok', statements: [{ command: 'DELETE', rowCount: 40 }] });
    const [row] = await meta<{ detail: { kinds: string[]; sql: string } }>(
      "select detail from audit_log where action = 'sql.guard_override' order by id desc limit 1");
    expect(row!.detail).toEqual({ kinds: ['delete_all'], sql: 'delete from t' });
  });

  it('a wrong name is refused with 400 confirm_mismatch', async () => {
    const res = await post('/run', runBody('truncate t', { confirmName: 'sql-route' }));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'confirm_mismatch', message: 'Type the project name exactly to run it anyway.' });
    expect((await asProject<{ n: string }>('select count(*) n from t')).rows[0]!.n).toBe('40');
  });

  it('read-only skips the guard', async () => {
    const res = await post('/run', runBody('delete from t', { readOnly: true }));
    expect(res.statusCode).toBe(200);
    expect(res.json<SqlRunResult>().error!.kind).toBe('read_only');
  });

  it('BEGIN in a read-only run is refused with 400 transaction_control', async () => {
    const res = await post('/run', runBody('begin; select 1; commit', { readOnly: true }));
    expect(res.statusCode).toBe(400);
    expect(res.json().error).toBe('transaction_control');
  });

  it('a Read & write run during a replace restore is refused with 409 busy', async () => {
    const [b] = await meta<{ id: number }>(
      `insert into backup (project_id, db_name, major_version, kind, location, storage_key) values ($1, $2, 18, 'manual', 'local', 'k') returning id`,
      [project.id, project.dbName]);
    const [job] = await meta<{ id: number }>(
      `insert into restore_job (backup_id, mode, source_project_id, target_project_id, target_name) values ($1, 'replace', $2, $2, $3) returning id`,
      [b!.id, project.id, project.name]);
    try {
      const res = await post('/run', runBody('select 1'));
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: 'busy', message: "A restore is replacing sql-routes's database right now. Run this again when it has finished." });
      expect((await post('/run', runBody('select 1', { readOnly: true }))).statusCode).toBe(200);
    } finally {
      await meta("update restore_job set status = 'failed' where id = $1", [job!.id]);
    }
  });
});

describe('cancel', () => {
  it('cancel stops a running query', async () => {
    const body = runBody('select pg_sleep(30)');
    const running = post('/run', body);
    await until(async () => (await roleSessions(`basalt-sql-${body.runId}`)) === 1);
    const c = await post('/cancel', { runId: body.runId });
    expect(c.statusCode).toBe(204);
    expect((await running).json<SqlRunResult>().status).toBe('cancelled');
    expect((await post('/cancel', { runId: body.runId })).statusCode).toBe(404);
  });

  it('closing the request cancels the run', async () => {
    const url = await t.app.listen({ port: 0, host: '127.0.0.1' });
    const body = runBody('select pg_sleep(30)');
    const abort = new AbortController();
    const req = fetch(`${url}${base}/run`, {
      method: 'POST', signal: abort.signal,
      headers: { ...s.headers, 'content-type': 'application/json', origin: 'https://db.test' }, body: JSON.stringify(body),
    }).catch(() => null);
    await until(async () => (await roleSessions(`basalt-sql-${body.runId}`)) === 1);
    abort.abort();
    await req;
    const began = Date.now();
    await until(async () => (await roleSessions(`basalt-sql-${body.runId}`)) === 0, 5000);
    expect(Date.now() - began).toBeLessThan(2000);
  });
});

describe('when the query never starts, or the login fails', () => {
  it('a request closed before its query starts runs nothing', async () => {
    const before = await meta<{ n: string }>('select count(*) n from query_history');
    await expect(t.deps.sql.run('sql-routes', runBody('delete from t where a <= 10'), { ip: '127.0.0.1', gone: () => true }))
      .rejects.toMatchObject({ code: 'client_closed' });
    expect((await asProject<{ n: string }>('select count(*) n from t')).rows[0]!.n).toBe('40');
    expect((await meta<{ n: string }>('select count(*) n from query_history'))[0]!.n).toBe(before[0]!.n);
  });

  it('a password changed outside Basalt is named on every read, not shown as a server error', async () => {
    await asProject(`alter role ${project.roleName} password 'changed-elsewhere'`);
    try {
      const want = { error: 'login_refused', message: expect.stringContaining("use Reset password in sql-routes's Settings") };
      const schema = await t.app.inject({ method: 'GET', url: `${base}/schema`, headers: s.headers });
      expect([schema.statusCode, schema.json()]).toEqual([409, want]);
      const explain = await post('/explain', { sql: 'select 1' });
      expect([explain.statusCode, explain.json()]).toEqual([409, want]);
      const exported = await post('/export', { sql: 'select 1', format: 'csv' });
      expect([exported.statusCode, exported.json()]).toEqual([409, want]);
      expect((await post('/run', runBody('select 1'))).json<SqlRunResult>().error).toMatchObject({ kind: 'login' });
    } finally {
      const c = new pg.Client({ ...t.pg.endpoint, user: project.roleName, password: 'changed-elsewhere', database: project.dbName });
      await c.connect();
      await c.query(`alter role ${project.roleName} password '${password}'`);
      await c.end();
    }
  });

  it('a server that is down says so', async () => {
    const parts = t.deps.sql as unknown as { o: ConstructorParameters<typeof SqlService>[0] };
    const down = new SqlService({ ...parts.o, config: { ...parts.o.config, pgEndpoints: { 18: { host: '127.0.0.1', port: 1 } } } });
    const want = { status: 503, code: 'unreachable', message: "Postgres 18 isn't reachable right now." };
    await expect(down.schema('sql-routes')).rejects.toMatchObject(want);
    await expect(down.explain('sql-routes', 'select 1')).rejects.toMatchObject(want);
    await expect(down.exportQuery('sql-routes', 'select 1', 'csv')).rejects.toMatchObject(want);
  });
});

describe('other routes', () => {
  it('explain, schema and export answer through the routes', async () => {
    const ex = await post('/explain', { sql: 'select * from t' });
    expect(ex.json().plan.join('\n')).toMatch(/Seq Scan on t/);
    const sc = await t.app.inject({ method: 'GET', url: `${base}/schema`, headers: s.headers });
    expect(sc.json().tables.find((x: { name: string }) => x.name === 't')).toMatchObject({ rowEstimate: 40 });
    const csv = await post('/export', { sql: 'select a from t order by a', format: 'csv' });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers['content-type']).toBe('text/csv; charset=utf-8');
    expect(csv.headers['content-disposition']).toMatch(/^attachment; filename="sql-routes-\d{8}-\d{4}\.csv"$/);
    expect(csv.body.split('\r\n').slice(0, 3)).toEqual(['a', '1', '2']);
    const json = await post('/export', { sql: 'select a from t order by a limit 2', format: 'json' });
    expect(json.headers['content-type']).toBe('application/json; charset=utf-8');
    expect(json.json()).toEqual([{ a: '1' }, { a: '2' }]);
    expect((await post('/export', { sql: 'delete from t', format: 'csv' })).json().error).toBe('not_exportable');
    const bad = await post('/export', { sql: 'select nope from t', format: 'csv' });
    expect(bad.statusCode).toBe(422);
    expect(bad.json()).toMatchObject({ error: 'query_failed', sqlError: { code: '42703' } });
    expect((await post('/explain', { sql: 'select 1; select 2' })).json().error).toBe('not_explainable');
  });

  it('saved queries round-trip; history pages with before', async () => {
    const created = await post('/saved', { name: 'Unpaid', sql: 'select 1' });
    expect(created.statusCode).toBe(201);
    const id = created.json().id;
    const patched = await t.app.inject({ method: 'PATCH', url: `${base}/saved/${id}`, headers: s.headers, payload: { sql: 'select 2' } });
    expect(patched.json()).toMatchObject({ id, name: 'Unpaid', sql: 'select 2' });
    expect((await post('/saved', { name: 'Unpaid', sql: 'x' })).json().error).toBe('name_taken');
    expect((await post('/saved', { name: '', sql: 'x' })).statusCode).toBe(400);
    const list = await t.app.inject({ method: 'GET', url: `${base}/saved`, headers: s.headers });
    expect(list.json().map((q: { name: string }) => q.name)).toEqual(['Unpaid']);
    expect((await t.app.inject({ method: 'DELETE', url: `${base}/saved/${id}`, headers: s.headers })).statusCode).toBe(204);
    for (const q of ['select 11', 'select 12', 'select 13']) await post('/run', runBody(q, { readOnly: true }));
    const p1 = (await t.app.inject({ method: 'GET', url: `${base}/history?limit=2`, headers: s.headers })).json<SqlHistoryPage>();
    expect(p1.entries.map((e) => e.sql)).toEqual(['select 13', 'select 12']);
    const p2 = (await t.app.inject({ method: 'GET', url: `${base}/history?limit=2&before=${p1.nextBefore}`, headers: s.headers })).json<SqlHistoryPage>();
    expect(p2.entries[0]!.sql).toBe('select 11');
  });

  it('requests without a session get 401, and writes without CSRF get 403', async () => {
    expect((await t.app.inject({ method: 'GET', url: `${base}/schema` })).statusCode).toBe(401);
    const noCsrf = await t.app.inject({ method: 'POST', url: `${base}/run`, headers: { cookie: s.cookie }, payload: runBody('select 1') });
    expect(noCsrf.statusCode).toBe(403);
    expect((await t.app.inject({ method: 'GET', url: '/api/projects/nope/sql/schema', headers: s.headers })).statusCode).toBe(404);
  });
});
