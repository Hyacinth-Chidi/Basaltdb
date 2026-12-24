import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectDetail, ProjectOverview, ProjectSummary, ServerView, SqlRunResult } from '@basalt/shared';
import { startConnectedTest, type ConnectedTest } from './helpers/connected.js';

let c: ConnectedTest;
let id: number;

beforeAll(async () => {
  c = await startConnectedTest();
  await c.sql('postgres', "create role shop_app login password 'shop-pw' connection limit 25");
  await c.sql('postgres', "create role \"Weird Owner\" login password 'odd''pw'");
  await c.sql('postgres', "create role twin login password 'twin-pw'");
  await c.sql('postgres', 'create role sleeper');
  await c.sql('postgres', "create role plain login password 'plain-pw'");
  await c.sql('postgres', 'create database shop owner shop_app');
  await c.sql('postgres', 'create database "Weird DB" owner "Weird Owner"');
  await c.sql('postgres', 'create database twin_a owner twin');
  await c.sql('postgres', 'create database twin_b owner twin');
  await c.sql('postgres', 'create database legacy');
  await c.sql('shop', 'create table orders (id int primary key, note text); insert into orders values (1, \'first\'), (2, \'second\'); analyze orders', { user: 'shop_app', password: 'shop-pw' });
}, 300_000);
afterAll(async () => { await c?.close(); });

describe('connecting a server', () => {
  it('test says what it found, or why not, and stores nothing', async () => {
    const test = (over: object) => c.call('POST', '/api/servers/test', { ...c.ext.endpoint, user: c.ext.user, password: c.ext.password, ...over });
    expect((await test({})).json()).toMatchObject({ ok: true, majorVersion: 17 });
    expect((await test({ password: 'nope' })).json()).toMatchObject({ ok: false, message: expect.stringContaining('refused that user name or password') });
    expect((await test({ user: 'plain', password: 'plain-pw' })).json()).toMatchObject({ ok: false, message: expect.stringContaining('isn’t a superuser') });
    expect((await test({ port: 1 })).json()).toMatchObject({ ok: false, message: expect.stringContaining('Can’t reach') });
    expect((await c.t.deps.meta.query("select 1 from server where kind = 'connected'")).rowCount).toBe(0);
  });

  it('refuses one of Basalt’s own servers and reserved names', async () => {
    const own = await c.call('POST', '/api/servers', { name: 'mine', ...c.t.pg.endpoint, user: c.t.pg.user, password: c.t.pg.password });
    expect([own.statusCode, own.json().error]).toEqual([409, 'own_server']);
    const reserved = await c.call('POST', '/api/servers', { name: 'basalt-pg17', ...c.ext.endpoint, user: c.ext.user, password: c.ext.password });
    expect([reserved.statusCode, reserved.json().error]).toEqual([400, 'invalid_input']);
  });

  it('connects with sealed credentials that never come back, and only once', async () => {
    id = await c.connect();
    const { rows } = await c.t.deps.meta.query<{ admin_credentials_enc: Buffer }>('select admin_credentials_enc from server where id = $1', [id]);
    expect(rows[0]!.admin_credentials_enc.includes(Buffer.from(c.ext.password))).toBe(false);
    const again = await c.call('POST', '/api/servers', { name: 'again', ...c.ext.endpoint, user: c.ext.user, password: c.ext.password });
    expect([again.statusCode, again.json().error]).toEqual([409, 'already_connected']);

    const servers = await c.call('GET', '/api/servers');
    expect(servers.body).not.toContain(c.ext.password);
    const found = servers.json<ServerView[]>().find((x) => x.id === id)!;
    expect(found).toMatchObject({ name: 'old-app', kind: 'connected', majorVersion: 17, status: 'online', publishedPort: null, projectCount: 0 });
    const audit = await c.call('GET', '/api/audit');
    expect(audit.body).toContain('server.connected');
    expect(audit.body).not.toContain(c.ext.password);
  });

  it('a new project can’t be put on it', async () => {
    const options = (await c.call('GET', '/api/projects/new-options')).json<{ versions: Array<{ majorVersion: number }> }>();
    expect(options.versions.map((v) => v.majorVersion)).toEqual([18]);
    const res = await c.call('POST', '/api/projects', { name: 'fresh', majorVersion: 17, backupsEnabled: true, internetAccess: false });
    expect(res.json().error).toBe('version_unavailable');
  });
});

describe('adopting databases', () => {
  it('lists them with their owners, suggested names and shared logins', async () => {
    const { databases, logins } = await c.databases(id);
    expect(databases.map((d) => d.name).sort()).toEqual(['Weird DB', 'legacy', 'shop', 'twin_a', 'twin_b']);
    const by = Object.fromEntries(databases.map((d) => [d.name, d]));
    expect(by.shop).toMatchObject({ owner: 'shop_app', ownerCanLogin: true, suggestedName: 'shop', limitedReason: null, project: null, problem: null });
    expect(by['Weird DB']).toMatchObject({ owner: 'Weird Owner', suggestedName: 'weird-db', limitedReason: null });
    expect(by.twin_a!.limitedReason).toBe('shared');
    expect(by.legacy!.limitedReason).toBe('basalt_admin');
    expect(logins).toContain('plain');
    expect(logins).not.toContain('sleeper');
  });

  it('adopts one as a project whose password is unknown', async () => {
    const p = await c.adopt(id, 'shop', 'shop', 'shop_app');
    expect(p).toMatchObject({
      name: 'shop', source: 'adopted', dbName: 'shop', roleName: 'shop_app', serverName: 'old-app', majorVersion: 17, connectionLimit: 25,
      internetAccess: false, backupsEnabled: true, limitedReason: null, passwordKnown: false,
      connection: { vps: c.ext.endpoint, elsewhere: null },
    });
    const list = (await c.call('GET', '/api/projects')).json<ProjectSummary[]>();
    expect(list.find((x) => x.name === 'shop')).toMatchObject({ health: 'healthy', sizeBytes: expect.any(Number) });
    const overview = (await c.call('GET', '/api/projects/shop/overview')).json<ProjectOverview>();
    expect(overview).toMatchObject({ tableCount: 1, largestTables: [{ schema: 'public', name: 'orders', rowEstimate: 2 }] });
    expect((await c.databases(id)).databases.find((d) => d.name === 'shop')!.project).toBe('shop');
  });

  it('refuses the same database twice, a user that can’t log in, and a taken or bad name', async () => {
    const adopt = async (dbName: string, name: string, roleName: string) => {
      const res = await c.call('POST', `/api/servers/${id}/adopt`, { dbName, name, roleName });
      return [res.statusCode, res.json().error];
    };
    expect(await adopt('shop', 'shop-again', 'shop_app')).toEqual([409, 'already_adopted']);
    expect(await adopt('twin_a', 'shop', 'twin')).toEqual([409, 'name_taken']);
    expect(await adopt('twin_a', 'twin-a', 'sleeper')).toEqual([400, 'role_invalid']);
    expect(await adopt('twin_a', 'Twin A', 'twin')).toEqual([400, 'name_invalid']);
    expect(await adopt('nosuch', 'nosuch', 'twin')).toEqual([404, 'not_found']);
    expect(await adopt('postgres', 'maintenance', 'plain')).toEqual([404, 'not_found']);
  });

  it('asks for the password, takes only the right one, and then runs SQL', async () => {
    const run = () => c.call('POST', '/api/projects/shop/sql/run', { runId: crypto.randomUUID(), sql: 'select note from orders order by id', readOnly: true });
    expect((await run()).json().error).toBe('no_password');
    const wrong = await c.call('POST', '/api/projects/shop/password', { password: 'nope' });
    expect([wrong.statusCode, wrong.json().error]).toEqual([400, 'password_wrong']);
    expect((await c.call('GET', '/api/projects/shop')).json<ProjectDetail>().passwordKnown).toBe(false);
    expect((await c.call('POST', '/api/projects/shop/password', { password: 'shop-pw' })).statusCode).toBe(204);
    expect((await c.call('GET', '/api/projects/shop')).json<ProjectDetail>().passwordKnown).toBe(true);
    const res = (await run()).json<SqlRunResult>();
    expect(res.error).toBeNull();
    expect(res.rows!.rows).toEqual([['first'], ['second']]);
    expect((await c.call('GET', '/api/projects/shop/sql/schema')).json().tables).toHaveLength(1);
  });

  it('cancels a query running on a connected server', async () => {
    const runId = crypto.randomUUID();
    const running = c.call('POST', '/api/projects/shop/sql/run', { runId, sql: 'select pg_sleep(30)', readOnly: true });
    let found = 404;
    for (let i = 0; i < 100 && found === 404; i++) {
      await new Promise((r) => setTimeout(r, 100));
      const res = await c.call('POST', '/api/projects/shop/sql/cancel', { runId });
      found = res.statusCode;
    }
    expect((await running).json<SqlRunResult>().status).toBe('cancelled');
  });

  it('a name Postgres has to quote works everywhere: password, limit and SQL', async () => {
    const p = await c.adopt(id, 'Weird DB', 'weird-db', 'Weird Owner');
    expect(p).toMatchObject({ dbName: 'Weird DB', connectionLimit: -1 });
    const reset = await c.call('POST', '/api/projects/weird-db/reset-password');
    expect(reset.statusCode, reset.body).toBe(200);
    expect(await c.sql('Weird DB', 'select 1 as one', { user: 'Weird Owner', password: reset.json().password })).toEqual([{ one: 1 }]);
    const limited = await c.call('PATCH', '/api/projects/weird-db', { connectionLimit: 7 });
    expect(limited.json<ProjectDetail>().connectionLimit).toBe(7);
    expect(await c.sql('postgres', "select rolconnlimit as n from pg_roles where rolname = 'Weird Owner'")).toEqual([{ n: 7 }]);
    const run = await c.call('POST', '/api/projects/weird-db/sql/run', { runId: crypto.randomUUID(), sql: 'select current_database()', readOnly: true });
    expect(run.json<SqlRunResult>().rows!.rows).toEqual([['Weird DB']]);
  });
});

describe('a shared login', () => {
  it('is never changed: no password reset and no connection limit', async () => {
    expect(await c.adopt(id, 'twin_a', 'twin-a', 'twin')).toMatchObject({ limitedReason: 'shared' });
    expect(await c.adopt(id, 'twin_b', 'twin-b', 'twin')).toMatchObject({ limitedReason: 'shared' });
    expect(await c.adopt(id, 'legacy', 'legacy', c.ext.user)).toMatchObject({ limitedReason: 'basalt_admin' });
    for (const name of ['twin-a', 'legacy']) {
      const reset = await c.call('POST', `/api/projects/${name}/reset-password`);
      expect([reset.statusCode, reset.json().error]).toEqual([409, 'limited']);
      const limit = await c.call('PATCH', `/api/projects/${name}`, { connectionLimit: 3 });
      expect([limit.statusCode, limit.json().error]).toEqual([409, 'limited']);
    }
    expect(await c.sql('twin_a', 'select 1 as one', { user: 'twin', password: 'twin-pw' })).toEqual([{ one: 1 }]);
  });

  it('is noticed when it became shared after adoption', async () => {
    await c.sql('postgres', 'grant connect on database twin_a to shop_app');
    const reset = await c.call('POST', '/api/projects/shop/reset-password');
    expect([reset.statusCode, reset.json().error]).toEqual([409, 'limited']);
    expect((await c.call('GET', '/api/projects/shop')).json<ProjectDetail>().limitedReason).toBe('shared');
    await c.sql('postgres', 'revoke connect on database twin_a from shop_app');
    expect((await c.call('GET', '/api/projects/shop')).json<ProjectDetail>().limitedReason).toBeNull();
  });

  it('internet access can’t be switched on for an adopted project', async () => {
    const res = await c.call('PATCH', '/api/projects/shop', { internetAccess: true });
    expect([res.statusCode, res.json().error]).toEqual([409, 'not_managed']);
  });
});

describe('forgetting', () => {
  it('a server with projects can’t be disconnected', async () => {
    const res = await c.call('DELETE', `/api/servers/${id}`);
    expect([res.statusCode, res.json().error]).toEqual([409, 'has_projects']);
  });

  it('removing a project leaves its database, user and data as they were', async () => {
    const wrong = await c.call('DELETE', '/api/projects/shop', { confirmName: 'nope' });
    expect(wrong.json().error).toBe('confirm_mismatch');
    for (const name of ['shop', 'weird-db', 'twin-a', 'twin-b', 'legacy']) {
      const res = await c.call('DELETE', `/api/projects/${name}`, { confirmName: name });
      expect(res.statusCode, res.body).toBe(204);
    }
    expect(await c.sql('shop', 'select count(*)::int as n from orders', { user: 'shop_app', password: 'shop-pw' })).toEqual([{ n: 2 }]);
    expect((await c.databases(id)).databases).toHaveLength(5);
  });

  it('a login that changed shows the server offline until it is entered again', async () => {
    await c.sql('postgres', `create role second_admin superuser login password 'second'`);
    expect((await c.call('PATCH', `/api/servers/${id}`, { user: 'second_admin', password: 'wrong' })).json().error).toBe('login_refused');
    expect((await c.call('PATCH', `/api/servers/${id}`, { user: 'second_admin', password: 'second' })).statusCode).toBe(204);
    expect((await c.databases(id)).databases.find((d) => d.name === 'legacy')!.limitedReason).toBe('superuser');
    await c.sql('postgres', `alter role second_admin password 'third'`);
    await c.t.deps.connected.load();
    const view = (await c.call('GET', '/api/servers')).json<ServerView[]>().find((x) => x.id === id)!;
    expect(view).toMatchObject({ status: 'offline', statusDetail: expect.stringContaining('login failed') });
    expect((await c.call('PATCH', `/api/servers/${id}`, { password: 'third' })).statusCode).toBe(204);
  });

  it('disconnects once empty, and the server can be connected again', async () => {
    expect((await c.call('DELETE', `/api/servers/${id}`)).statusCode).toBe(204);
    expect((await c.call('GET', `/api/servers/${id}/databases`)).statusCode).toBe(404);
    id = await c.connect('back-again');
  });
});
