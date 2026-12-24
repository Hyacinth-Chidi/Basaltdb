import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectRow } from '../src/projects/repo.js';
import { connectAsProject, withReadOnlySession, type ProjectLogin } from '../src/sql/connect.js';
import { passwordRefusedMessage, projectLoginMessage } from '../src/projects/login-errors.js';
import { makeTestApp, type TestApp } from './helpers/app.js';

let t: TestApp;
let project: ProjectRow;
let login: ProjectLogin;
const ctx = { ip: '127.0.0.1' };
const session = { applicationName: 'basalt-sql-test1234', statementTimeoutMs: 7000, lockTimeoutMs: 3000 };

/** A superuser session in the project's database, for setting up and checking from outside. */
async function admin<T>(fn: (c: pg.Client) => Promise<T>): Promise<T> {
  const c = new pg.Client({ ...t.pg.endpoint, user: t.pg.user, password: t.pg.password, database: project.dbName });
  await c.connect();
  try { return await fn(c); } finally { await c.end(); }
}

async function failure(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected a failure');
}

beforeAll(async () => {
  t = await makeTestApp();
  const made = await t.projects.create({ name: 'sql-connect', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx);
  project = made.project;
  login = { major: 18, database: project.dbName, user: project.roleName, password: made.password };
  await admin((c) => c.query(`create table public.t (a int); alter table public.t owner to ${project.roleName}; insert into public.t values (1)`));
}, 180_000);
afterAll(async () => { await t?.close(); });

describe('connectAsProject', () => {
  it("connects as the project role with the run's application_name", async () => {
    const c = await connectAsProject(t.deps.config, login, session);
    try {
      const { rows: [me] } = await c.query<{ u: string; app: string }>(
        'select current_user u, (select application_name from pg_catalog.pg_stat_activity where pid = pg_catalog.pg_backend_pid()) app',
      );
      expect(me).toEqual({ u: project.roleName, app: 'basalt-sql-test1234' });
    } finally { await c.end(); }
  });

  it('the session has the statement and lock timeouts', async () => {
    const c = await connectAsProject(t.deps.config, login, session);
    try {
      expect((await c.query('show statement_timeout')).rows[0].statement_timeout).toBe('7s');
      expect((await c.query('show lock_timeout')).rows[0].lock_timeout).toBe('3s');
    } finally { await c.end(); }
  });
});

describe('withReadOnlySession', () => {
  const ro = { applicationName: 'basalt-sql-schema', statementTimeoutMs: 5000 };

  it('a read-only session refuses writes and SET transaction_read_only = off', async () => {
    const write = await failure(withReadOnlySession(t.deps.config, login, ro, (c) => c.query('insert into public.t values (2)')));
    expect((write as { code?: string }).code).toBe('25006');
    const escape = await failure(withReadOnlySession(t.deps.config, login, ro, async (c) => {
      await c.query('set transaction_read_only = off');
      await c.query('insert into public.t values (3)');
    }));
    expect((escape as { code?: string }).code).toMatch(/^(25006|25001)$/);
    const n = await admin((c) => c.query<{ n: string }>('select count(*) n from public.t'));
    expect(n.rows[0]!.n).toBe('1');
    const lock = await withReadOnlySession(t.deps.config, login, ro, async (c) => (await c.query('show lock_timeout')).rows[0].lock_timeout);
    expect(lock).toBe('1s');
  });

  it('a read-only session rolls back even when fn throws', async () => {
    const e = await failure(withReadOnlySession(t.deps.config, login, ro, async (c) => {
      await c.query('select 1');
      throw new Error('boom');
    }));
    expect((e as Error).message).toBe('boom');
    const leftover = await admin((c) => c.query(`select count(*) n from pg_catalog.pg_stat_activity where usename = $1 and application_name = 'basalt-sql-schema'`, [project.roleName]));
    expect(leftover.rows[0].n).toBe('0');
  });
});

describe('login errors', () => {
  const subject = () => ({ name: project.name, roleName: project.roleName, connectionLimit: 2 });

  it('a wrong password maps to the Reset password message, which never contains the password', async () => {
    const e = await failure(connectAsProject(t.deps.config, { ...login, password: 'not-the-password' }, session));
    const msg = projectLoginMessage(e, subject());
    expect(msg).toBe(passwordRefusedMessage(subject()));
    expect(msg).toBe(`Postgres refused ${project.roleName}'s stored password. If it was changed outside Basaltdb, use Reset password in sql-connect's Settings, then update your app's URL.`);
    expect(msg).not.toContain(login.password);
    expect(projectLoginMessage(new Error('something else'), subject())).toBeNull();
  });

  it('a role at its connection limit maps to the limit message', async () => {
    await admin((c) => c.query(`alter role ${project.roleName} connection limit 1`));
    const held = await connectAsProject(t.deps.config, login, session);
    try {
      const e = await failure(connectAsProject(t.deps.config, login, session));
      expect(projectLoginMessage(e, { ...subject(), connectionLimit: 1 })).toBe(
        `No connection is free for ${project.roleName}: it is at its limit of 1, or Postgres is full. Close some connections, or raise the limit in sql-connect's Settings.`,
      );
    } finally {
      await held.end();
      await admin((c) => c.query(`alter role ${project.roleName} connection limit -1`));
    }
  });

  it("a missing database maps to the swap message", async () => {
    const e = await failure(connectAsProject(t.deps.config, { ...login, database: 'no_such_db' }, session));
    expect(projectLoginMessage(e, subject())).toBe("sql-connect's database isn't there right now. A restore may be swapping it; try again in a moment.");
  });
});
