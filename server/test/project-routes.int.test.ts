import { Writable } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type {
  AuditPage, CreateProjectResponse, NewProjectOptions, ProjectDetail, ProjectSummary, ServerStatus, ServerView, VersionOption,
} from '@basalt/shared';
import { AppError } from '../src/errors.js';
import { buildApp } from '../src/http/app.js';
import { versionOptions } from '../src/http/project-routes.js';
import { makeTestApp, type AdminSession, type TestApp } from './helpers/app.js';

let t: TestApp;
let s: AdminSession;

beforeAll(async () => {
  t = await makeTestApp();
  await t.app.ready();
  s = await t.adminSession();
}, 120_000);
afterAll(async () => { await t?.close(); });

const call = (method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown, headers: Record<string, string> = s.headers) =>
  t.app.inject({ method, url, headers, ...(payload === undefined ? {} : { payload: payload as object }) });
const create = (name: string, over: Record<string, unknown> = {}) =>
  call('POST', '/api/projects', { name, majorVersion: 18, backupsEnabled: true, internetAccess: false, ...over });

describe('project routes', () => {
  it('every project route answers 401 without a session and 403 without the CSRF token on writes', async () => {
    const routes: Array<['GET' | 'POST' | 'PATCH' | 'DELETE' | 'PUT', string, boolean]> = [
      ['GET', '/api/projects', false], ['GET', '/api/projects/new-options', false], ['POST', '/api/projects', true],
      ['GET', '/api/projects/x', false], ['GET', '/api/projects/x/overview', false],
      ['POST', '/api/projects/x/reveal-password', true], ['POST', '/api/projects/x/reset-password', true],
      ['PATCH', '/api/projects/x', true], ['DELETE', '/api/projects/x', true],
      ['GET', '/api/settings', false], ['PUT', '/api/settings/public-host', true], ['PUT', '/api/settings/defaults', true],
      ['GET', '/api/audit', false],
    ];
    for (const [method, url, write] of routes) {
      const anon = await t.app.inject({ method, url, payload: write ? {} : undefined });
      expect(anon.statusCode, `${method} ${url} without a session`).toBe(401);
      if (write) {
        const noCsrf = await t.app.inject({ method, url, headers: { cookie: s.cookie }, payload: {} });
        expect(noCsrf.statusCode, `${method} ${url} without CSRF`).toBe(403);
        expect(noCsrf.json().error).toBe('csrf');
      }
    }
  });

  it('POST /api/projects returns 201 with the password and a ProjectDetail whose vps host is basalt-pg18:5432', async () => {
    const res = await create('alpha');
    expect(res.statusCode).toBe(201);
    const body = res.json<CreateProjectResponse>();
    expect(body.password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(body.project).toMatchObject({
      name: 'alpha', dbName: 'alpha', roleName: 'alpha', majorVersion: 18, serverName: 'basalt-pg18', internetAccess: false,
      backupsEnabled: true, source: 'created', retentionDays: 14, connectionLimit: 40, editorTimeoutSeconds: 60,
      connection: { database: 'alpha', user: 'alpha', vps: { host: 'basalt-pg18', port: 5432 }, elsewhere: null },
    });
    expect(JSON.stringify(body.project)).not.toContain(body.password);
    expect(Date.parse(body.project.createdAt)).not.toBeNaN();
    expect(t.pg).toBeDefined();
  });

  it('maps service errors through unchanged', async () => {
    const taken = await create('alpha');
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error).toBe('name_taken');
    const bad = await create('Bad Name');
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('name_invalid');
    const nope = await create('beta', { majorVersion: 19 });
    expect(nope.statusCode).toBe(409);
    expect(nope.json().error).toBe('version_unavailable');
    const malformed = await call('POST', '/api/projects', { name: 'beta' });
    expect(malformed.statusCode).toBe(400);
    expect(malformed.json().error).toBe('invalid_input');
    const missing = await call('GET', '/api/projects/nosuch');
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('not_found');
    expect((await call('GET', '/api/projects/nosuch/overview')).statusCode).toBe(404);
  });

  it('elsewhere is null while internet access is off and uses the public host and published port when on', async () => {
    expect((await call('GET', '/api/projects/alpha')).json<ProjectDetail>().connection.elsewhere).toBeNull();
    await call('PUT', '/api/settings/public-host', { publicHost: 'db.example.org' });
    const on = await call('PATCH', '/api/projects/alpha', { internetAccess: true });
    expect(on.statusCode).toBe(200);
    expect(on.json<ProjectDetail>().connection.elsewhere).toEqual({ host: 'db.example.org', port: 5418 });
    expect((await call('GET', '/api/projects/alpha')).json<ProjectDetail>().connection.elsewhere).toEqual({ host: 'db.example.org', port: 5418 });
    await call('PUT', '/api/settings/public-host', { publicHost: null });
    const dflt = await call('GET', '/api/projects/alpha');
    expect(dflt.json<ProjectDetail>().connection.elsewhere).toEqual({ host: 'db.test', port: 5418 });
    const off = await call('PATCH', '/api/projects/alpha', { internetAccess: false });
    expect(off.json<ProjectDetail>().connection.elsewhere).toBeNull();
  });

  it('GET /api/projects lists only ready projects with health and size', async () => {
    const server = (await t.registry.managedServer(18))!;
    await new (await import('../src/projects/repo.js')).ProjectRepo(t.deps.meta, t.deps.config.secretKey).insertCreating({
      name: 'half-made', displayName: 'half-made', serverId: server.id, dbName: 'half_made', roleName: 'half_made',
      internetAccess: false, backupsEnabled: true, connectionLimit: 40, editorTimeoutSeconds: 60, retentionDays: 14,
    });
    const res = await call('GET', '/api/projects');
    expect(res.statusCode).toBe(200);
    const list = res.json<ProjectSummary[]>();
    expect(list.map((p) => p.name)).toEqual(['alpha']);
    expect(list[0]).toMatchObject({ health: 'healthy', majorVersion: 18, serverName: 'basalt-pg18', connectionLimit: 40 });
    expect(list[0]!.sizeBytes).toBeGreaterThan(0);
    expect(list[0]).not.toHaveProperty('connection');
    expect((await call('GET', '/api/projects/half-made')).statusCode).toBe(404);
  });

  it('serves the overview, reveals and resets the password, and updates settings', async () => {
    const ov = await call('GET', '/api/projects/alpha/overview');
    expect(ov.statusCode).toBe(200);
    expect(ov.json()).toMatchObject({ health: 'healthy', connectionLimit: 40 });

    const shown = await call('POST', '/api/projects/alpha/reveal-password', { via: 'show' });
    expect(shown.json<{ password: string }>().password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect((await call('POST', '/api/projects/alpha/reveal-password', { via: 'peek' })).statusCode).toBe(400);
    const reset = await call('POST', '/api/projects/alpha/reset-password');
    expect(reset.statusCode).toBe(200);
    const again = await call('POST', '/api/projects/alpha/reveal-password', { via: 'copy' });
    expect(again.json<{ password: string }>().password).toBe(reset.json<{ password: string }>().password);
    expect(again.json<{ password: string }>().password).not.toBe(shown.json<{ password: string }>().password);

    const patched = await call('PATCH', '/api/projects/alpha', { displayName: 'Alpha one', connectionLimit: 20 });
    expect(patched.json<ProjectDetail>()).toMatchObject({ displayName: 'Alpha one', connectionLimit: 20 });
    expect((await call('PATCH', '/api/projects/alpha', { connectionLimit: 0 })).statusCode).toBe(400);
  });

  it('new-options lists the enabled versions with the default and counts', async () => {
    await t.registry.probeAll(); // new-options reads the stored status
    const res = await call('GET', '/api/projects/new-options');
    expect(res.statusCode).toBe(200);
    const body = res.json<NewProjectOptions>();
    expect(body.versions).toEqual([{ majorVersion: 18, serverName: 'basalt-pg18', status: 'online', projectCount: 1, tag: 'recommended' }]);
    expect(body.defaults).toMatchObject({ majorVersion: 18, connectionLimit: 40, internetAccess: false, backupsEnabled: true });
  });

  it('GET /api/servers includes projectCount and publishedPort', async () => {
    const list = (await call('GET', '/api/servers')).json<ServerView[]>();
    expect(list.find((x) => x.name === 'basalt-pg18')).toMatchObject({ projectCount: 1, publishedPort: 5418 });
  });

  it('DELETE needs the typed name', async () => {
    await create('gone');
    const wrong = await call('DELETE', '/api/projects/gone', { confirmName: 'goner' });
    expect(wrong.statusCode).toBe(400);
    expect(wrong.json().error).toBe('confirm_mismatch');
    expect((await call('GET', '/api/projects/gone')).statusCode).toBe(200);
    const ok = await call('DELETE', '/api/projects/gone', { confirmName: 'gone' });
    expect(ok.statusCode).toBe(204);
    expect(ok.body).toBe('');
    expect((await call('GET', '/api/projects/gone')).statusCode).toBe(404);
    expect((await call('DELETE', '/api/projects/gone', { confirmName: 'gone' })).statusCode).toBe(404);
  });

  it("delete with skipBackup: true → 204, 'yes' → 400, wrong confirmName → 400", async () => {
    await create('no-backup');
    const odd = await call('DELETE', '/api/projects/no-backup', { confirmName: 'no-backup', skipBackup: 'yes' });
    expect(odd.statusCode).toBe(400);
    const wrong = await call('DELETE', '/api/projects/no-backup', { confirmName: 'nobackup', skipBackup: true });
    expect([wrong.statusCode, wrong.json().error]).toEqual([400, 'confirm_mismatch']);
    expect((await call('GET', '/api/projects/no-backup')).statusCode).toBe(200);
    expect((await call('DELETE', '/api/projects/no-backup', { confirmName: 'no-backup', skipBackup: true })).statusCode).toBe(204);
    const { rows } = await t.deps.meta.query("select detail from audit_log where action = 'project.deleted' and target = 'no-backup'");
    expect(rows).toEqual([{ detail: { backup: 'skipped' } }]);
    expect((await t.deps.meta.query("select 1 from backup where project_name = 'no-backup'")).rows).toEqual([]);
  });

  it('audit page returns newest first and pages with before', async () => {
    const all = (await call('GET', '/api/audit?limit=200')).json<AuditPage>();
    expect(all.nextBefore).toBeNull();
    const ids = all.entries.map((e) => e.id);
    expect(ids).toEqual([...ids].sort((a, b) => b - a));
    expect(all.entries.length).toBeGreaterThan(4);
    expect(all.entries.map((e) => e.action)).toEqual(expect.arrayContaining(['project.created', 'project.deleted', 'project.password_revealed']));
    const created = all.entries.find((e) => e.action === 'project.created' && e.target === 'alpha')!;
    expect(created).toMatchObject({ detail: { majorVersion: 18, internetAccess: false }, ip: expect.any(String) });
    expect(Date.parse(created.at)).not.toBeNaN();

    const first = (await call('GET', '/api/audit?limit=2')).json<AuditPage>();
    expect(first.entries.map((e) => e.id)).toEqual(ids.slice(0, 2));
    expect(first.nextBefore).toBe(ids[1]);
    const second = (await call('GET', `/api/audit?limit=2&before=${first.nextBefore}`)).json<AuditPage>();
    expect(second.entries.map((e) => e.id)).toEqual(ids.slice(2, 4));
    for (const bad of ['limit=0', 'limit=201', 'before=0', 'before=abc', 'limit=1.5']) {
      expect((await call('GET', `/api/audit?${bad}`)).statusCode, bad).toBe(400);
    }
    const dflt = (await call('GET', '/api/audit')).json<AuditPage>();
    expect(dflt.entries.length).toBe(Math.min(50, ids.length));
  });

  it('logs a 500 AppError at error level with its code and URL but not the request body', async () => {
    const lines: string[] = [];
    const sink = new Writable({ write(chunk, _enc, cb) { lines.push(String(chunk)); cb(); } });
    const failing = new Proxy(t.projects, {
      get: (target, prop, recv) => (prop === 'create'
        ? async () => { throw new AppError(500, 'create_failed', 'Couldn’t create the project: boom'); }
        : Reflect.get(target, prop, recv)),
    });
    const app = await buildApp({ ...t.deps, projects: failing, logger: { level: 'error', stream: sink } });
    try {
      const res = await app.inject({
        method: 'POST', url: '/api/projects', headers: s.headers,
        payload: { name: 'topsecret-marker', majorVersion: 18, backupsEnabled: true, internetAccess: false },
      });
      expect(res.statusCode).toBe(500);
      expect(res.json()).toEqual({ error: 'create_failed', message: 'Couldn’t create the project: boom' });
    } finally { await app.close(); }
    const entry = lines.map((l) => JSON.parse(l) as Record<string, unknown>).find((l) => l.code === 'create_failed');
    expect(entry).toMatchObject({ level: 50, code: 'create_failed', method: 'POST', url: '/api/projects' });
    expect(String(entry!.message ?? entry!.msg)).toContain('boom');
    expect(lines.join('')).not.toContain('topsecret-marker');
  });
});

describe('versionOptions', () => {
  const srv = (majorVersion: number, status: ServerStatus = 'online') => ({ majorVersion, name: `basalt-pg${majorVersion}`, status });
  const counts = new Map([[17, 2], [18, 5]]);

  it('new-options tags 18 recommended and 19 newest when 17, 18 and 19 are enabled', () => {
    const out = versionOptions([srv(19), srv(17), srv(18)], 18, 18, counts);
    expect(out).toEqual<VersionOption[]>([
      { majorVersion: 17, serverName: 'basalt-pg17', status: 'online', projectCount: 2, tag: null },
      { majorVersion: 18, serverName: 'basalt-pg18', status: 'online', projectCount: 5, tag: 'recommended' },
      { majorVersion: 19, serverName: 'basalt-pg19', status: 'online', projectCount: 0, tag: 'newest' },
    ]);
  });

  it('falls back to the primary when the default is not enabled, and tags nothing newest', () => {
    const out = versionOptions([srv(17), srv(18), srv(19, 'disabled')], 19, 18, counts);
    expect(out.map((o) => [o.majorVersion, o.tag])).toEqual([[17, null], [18, 'recommended']]);
  });
});
