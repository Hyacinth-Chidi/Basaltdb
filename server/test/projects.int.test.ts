import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectDefaults } from '@basalt/shared';
import { BackupSettings } from '../src/backups/settings.js';
import { open } from '../src/crypto/secretbox.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { HbaManager } from '../src/hba/manager.js';
import { scramVerifier } from '../src/projects/secrets.js';
import { pgAdmin } from '../src/projects/pg-admin.js';
import { ProjectRepo } from '../src/projects/repo.js';
import { ProjectService } from '../src/projects/service.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { ServerRegistry } from '../src/servers/registry.js';
import { SettingsRepo } from '../src/settings/settings-repo.js';
import { testConfig } from './helpers/app.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const ctx = { ip: '203.0.113.9' };
const KEY = randomBytes(32);
const ADMIN_PASSWORD = randomBytes(18).toString('hex');

let pg18: TestPg;
let pg17: TestPg;
let meta: pg.Pool;
let pools: AdminPools;
let repo: ProjectRepo;
let settings: SettingsRepo;
let registry: ServerRegistry;
let service: ProjectService;
let base: ReturnType<typeof testConfig>;

const defaults = (over: Partial<ProjectDefaults> = {}): ProjectDefaults => ({
  majorVersion: 18, connectionLimit: 40, backupsEnabled: true, internetAccess: false, editorTimeoutSeconds: 60, ...over,
});

const makeService = (over: Partial<ConstructorParameters<typeof ProjectService>[0]> = {}) =>
  new ProjectService({
    repo, settings, pools, meta, config: base, registry, logger,
    hba: new HbaManager({ store: null, pools, listInternetProjects: (m) => repo.internetProjects(m), logger }),
    ...over,
  });

async function clientFor(pgc: TestPg, user: string, password: string, database: string): Promise<pg.Client> {
  const c = new pg.Client({ host: pgc.endpoint.host, port: pgc.endpoint.port, user, password, database });
  await c.connect();
  return c;
}

const rejection = async (p: Promise<unknown>): Promise<{ status: number; code: string; message: string }> => {
  try { await p; } catch (e) { return e as { status: number; code: string; message: string }; }
  throw new Error('expected rejection');
};

beforeAll(async () => {
  [pg18, pg17] = await Promise.all([startPg(18, ADMIN_PASSWORD), startPg(17, ADMIN_PASSWORD)]);
  base = testConfig(pg18, { pgVersions: [17, 18], pgEndpoints: { 17: pg17.endpoint, 18: pg18.endpoint }, pgPublishedPorts: { 17: 5417, 18: 5418 }, secretKey: KEY });
  await ensureMetaDatabase(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  meta = createPool(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  await runMigrations(meta, MIGRATIONS_DIR);
  pools = new AdminPools(base);
  repo = new ProjectRepo(meta, KEY);
  settings = new SettingsRepo(meta);
  registry = new ServerRegistry(meta, base, { logger });
  await registry.syncManaged();
  service = makeService();
}, 240_000);

afterAll(async () => {
  await pools?.closeAll();
  await meta?.end();
  await pg18?.stop();
  await pg17?.stop();
});

describe('SettingsRepo', () => {
  it('returns the spec defaults until something is stored, and round-trips public host', async () => {
    expect(await settings.getDefaults()).toEqual(defaults());
    expect(await settings.getPublicHost()).toBeNull();
    await settings.setPublicHost('db.example.com');
    expect(await settings.getPublicHost()).toBe('db.example.com');
    await settings.setPublicHost(null);
    expect(await settings.getPublicHost()).toBeNull();
  });
});

describe('ProjectService', () => {
  it('creates role and database with the spec defaults and returns a 32-char password', async () => {
    const { project, password } = await service.create({ name: 'first-app', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx);
    expect(password).toHaveLength(32);
    expect(project).toMatchObject({
      name: 'first-app', dbName: 'first_app', roleName: 'first_app', majorVersion: 18, serverName: 'basalt-pg18',
      status: 'ready', internetAccess: false, backupsEnabled: true, retentionDays: 14, connectionLimit: 40,
      editorTimeoutSeconds: 60, source: 'created',
    });
    const c = await clientFor(pg18, 'first_app', password, 'first_app');
    await c.end();
    const { rows } = await pools.get(18).query("select has_database_privilege('public', 'first_app', 'CONNECT') as ok");
    expect(rows[0].ok).toBe(false);
    expect((await repo.getReady('first-app'))!.status).toBe('ready');
    expect(await repo.getPassword(project.id)).toBe(password);
    const raw = await meta.query('select password_enc from project where id = $1', [project.id]);
    expect(open(KEY, raw.rows[0].password_enc)).toBe(password);
  });

  it('takes a new project\'s retention_days from the backup schedule\'s default', async () => {
    const backupSettings = new BackupSettings(meta, KEY);
    await backupSettings.setSchedule({ enabled: true, time: '03:00', defaultRetentionDays: 30 });
    try {
      const { project } = await makeService({ backupSettings }).create({ name: 'retained-app', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx);
      expect(project.retentionDays).toBe(30);
    } finally {
      await meta.query("delete from setting where key = 'backup_schedule'");
    }
  });

  it('creates on the requested version', async () => {
    const { project, password } = await service.create({ name: 'on-seventeen', majorVersion: 17, backupsEnabled: false, internetAccess: false }, ctx);
    expect(project).toMatchObject({ majorVersion: 17, serverName: 'basalt-pg17', backupsEnabled: false });
    await (await clientFor(pg17, 'on_seventeen', password, 'on_seventeen')).end();
  });

  it('takes connection limit and editor timeout from the defaults setting', async () => {
    await settings.setDefaults(defaults({ connectionLimit: 25, editorTimeoutSeconds: 30 }));
    try {
      const { project } = await service.create({ name: 'limited-app', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx);
      const { rows } = await pools.get(18).query("select rolconnlimit from pg_roles where rolname = 'limited_app'");
      expect(rows[0].rolconnlimit).toBe(25);
      expect(project.connectionLimit).toBe(25);
      const row = await meta.query('select editor_timeout_seconds from project where id = $1', [project.id]);
      expect(row.rows[0].editor_timeout_seconds).toBe(30);
    } finally {
      await settings.setDefaults(defaults());
    }
  });

  it('refuses a reserved or invalid name with the fixture message', async () => {
    const e = await rejection(service.create({ name: 'postgres', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx));
    expect(e).toMatchObject({ status: 400, code: 'name_invalid', message: '“postgres” is reserved. Pick another name.' });
    const e2 = await rejection(service.create({ name: 'Bad Name', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx));
    expect(e2).toMatchObject({ status: 400, code: 'name_invalid' });
  });

  it('refuses a name already used by a project', async () => {
    const e = await rejection(service.create({ name: 'first-app', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx));
    expect(e).toMatchObject({ status: 409, code: 'name_taken', message: 'A project named “first-app” already exists.' });
  });

  it('refuses when a same-named database already exists on the server', async () => {
    await pools.get(18).query('create database taken_db');
    const e = await rejection(service.create({ name: 'taken-db', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx));
    expect(e).toMatchObject({ status: 409, code: 'name_taken', message: 'A database or user named taken_db already exists on Postgres 18.' });
    expect(await repo.getReady('taken-db')).toBeNull();
    expect((await meta.query("select 1 from project where name = 'taken-db'")).rowCount).toBe(0);
    // the pre-existing database is not ours and must survive the refusal
    expect((await pools.get(18).query("select 1 from pg_database where datname = 'taken_db'")).rowCount).toBe(1);
  });

  it('refuses a version that is not enabled', async () => {
    const e = await rejection(service.create({ name: 'no-such-version', majorVersion: 19, backupsEnabled: true, internetAccess: false }, ctx));
    expect(e).toMatchObject({ status: 409, code: 'version_unavailable', message: 'Postgres 19 isn’t running right now.' });
    expect((await meta.query("select 1 from project where name = 'no-such-version'")).rowCount).toBe(0);
  });

  it('rolls back role and row when CREATE DATABASE fails', async () => {
    await pools.get(18).query('create database clash_db');
    const stubbed = makeService({ pgAdmin: { ...pgAdmin, dbOrRoleExists: async () => false } });
    const e = await rejection(stubbed.create({ name: 'clash-db', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx));
    expect(e).toMatchObject({ status: 500, code: 'create_failed' });
    expect(e.message).toMatch(/^Couldn’t create the project: /);
    expect((await pools.get(18).query("select 1 from pg_roles where rolname = 'clash_db'")).rowCount).toBe(0);
    expect((await meta.query("select 1 from project where name = 'clash-db'")).rowCount).toBe(0);
    // the database we did not create is left alone
    expect((await pools.get(18).query("select 1 from pg_database where datname = 'clash_db'")).rowCount).toBe(1);
  });

  it('startup recovery removes a project stuck in creating', async () => {
    const server = (await registry.managedServer(18))!;
    const row = await repo.insertCreating({
      name: 'stuck-app', displayName: 'stuck-app', serverId: server.id, dbName: 'stuck_app', roleName: 'stuck_app',
      internetAccess: false, backupsEnabled: true, connectionLimit: 40, editorTimeoutSeconds: 60, retentionDays: 14,
    });
    expect((await repo.listInterrupted()).map((r) => r.id)).toContain(row.id);
    await pgAdmin.createRoleAndDatabase(pools.get(18), { db: 'stuck_app', role: 'stuck_app', verifier: scramVerifier('x'), connectionLimit: 5, marker: `basalt:project:${row.id}` });
    await service.recoverInterrupted();
    expect((await pools.get(18).query("select 1 from pg_roles where rolname = 'stuck_app'")).rowCount).toBe(0);
    expect((await pools.get(18).query("select 1 from pg_database where datname = 'stuck_app'")).rowCount).toBe(0);
    expect((await meta.query('select 1 from project where id = $1', [row.id])).rowCount).toBe(0);
  });

  const stuckRow = async (name: string, status: 'creating' | 'deleting' = 'creating') => {
    const server = (await registry.managedServer(18))!;
    const db = name.replaceAll('-', '_');
    const row = await repo.insertCreating({
      name, displayName: name, serverId: server.id, dbName: db, roleName: db,
      internetAccess: false, backupsEnabled: true, connectionLimit: 40, editorTimeoutSeconds: 60, retentionDays: 14,
    });
    if (status !== 'creating') await repo.setStatus(row.id, status);
    return { row, db };
  };
  const exists = async (kind: 'db' | 'role', name: string): Promise<boolean> =>
    ((await pools.get(18).query(kind === 'db' ? 'select 1 from pg_database where datname = $1' : 'select 1 from pg_roles where rolname = $1', [name])).rowCount ?? 0) > 0;

  it('recovery leaves a database and role it did not create', async () => {
    const { row, db } = await stuckRow('taken-rec');
    await pools.get(18).query(`create role ${db}`);
    await pools.get(18).query(`create database ${db} owner ${db}`);
    await service.recoverInterrupted();
    expect(await exists('db', db)).toBe(true);
    expect(await exists('role', db)).toBe(true);
    expect((await meta.query('select 1 from project where id = $1', [row.id])).rowCount).toBe(0);
  });

  it('recovery drops a role created before the crash', async () => {
    const { row, db } = await stuckRow('half-role');
    await pools.get(18).query(`create role ${db}`);
    await pools.get(18).query(`comment on role ${db} is 'basalt:project:${row.id}'`);
    await service.recoverInterrupted();
    expect(await exists('role', db)).toBe(false);
    expect((await meta.query('select 1 from project where id = $1', [row.id])).rowCount).toBe(0);
  });

  it('recovery finishes an interrupted delete', async () => {
    await service.create({ name: 'mid-delete', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx);
    const row = (await repo.getReady('mid-delete'))!;
    await repo.setStatus(row.id, 'deleting');
    await service.recoverInterrupted();
    expect(await exists('db', 'mid_delete')).toBe(false);
    expect(await exists('role', 'mid_delete')).toBe(false);
    expect((await meta.query('select 1 from project where id = $1', [row.id])).rowCount).toBe(0);
  });

  it('a marked role does not make a foreign database droppable', async () => {
    const { row, db } = await stuckRow('foreign-db');
    await pools.get(18).query(`create role ${db}`);
    await pools.get(18).query(`comment on role ${db} is 'basalt:project:${row.id}'`);
    await pools.get(18).query(`create database ${db}`);
    await service.recoverInterrupted();
    expect(await exists('db', db)).toBe(true);
    expect(await exists('role', db)).toBe(false);
  });

  const capture = () => {
    const errors: string[] = [];
    return { errors, logger: { info: () => {}, warn: () => {}, error: (m: string) => { errors.push(m); } } };
  };
  const req = (name: string, internetAccess = false) => ({ name, majorVersion: 18, backupsEnabled: true, internetAccess });
  const rowStatus = async (name: string): Promise<string | undefined> =>
    (await meta.query('select status from project where name = $1', [name])).rows[0]?.status;

  it('keeps the row as creating when CREATE DATABASE fails and the undo fails too; recovery then cleans up', async () => {
    await pools.get(18).query('create database undo_fail');
    const { errors, logger: log } = capture();
    const broken = makeService({
      logger: log,
      pgAdmin: {
        ...pgAdmin, dbOrRoleExists: async () => false,
        dropOwnedProject: async () => { throw new Error('connection lost'); },
      },
    });
    const e = await rejection(broken.create(req('undo-fail'), ctx));
    expect(e).toMatchObject({ status: 500, code: 'create_failed' });
    expect(await rowStatus('undo-fail')).toBe('creating');
    expect(errors.join('\n')).toContain('connection lost');
    expect(await exists('role', 'undo_fail')).toBe(true);
    await service.recoverInterrupted();
    expect(await exists('role', 'undo_fail')).toBe(false);
    expect(await exists('db', 'undo_fail')).toBe(true); // owned by basalt_admin, not by our role
    expect(await rowStatus('undo-fail')).toBeUndefined();
  });

  it('removes objects and row when a step after creation fails and the undo works', async () => {
    const failing = makeService({ hba: { sync: async () => { throw new Error('hba exploded'); } } as never });
    const e = await rejection(failing.create(req('late-fail', true), ctx));
    expect(e).toMatchObject({ status: 500, code: 'create_failed' });
    expect(await exists('db', 'late_fail')).toBe(false);
    expect(await exists('role', 'late_fail')).toBe(false);
    expect(await rowStatus('late-fail')).toBeUndefined();
  });

  it('remove: a failed drop with nothing dropped leaves the project ready, throws, and writes no audit row', async () => {
    await service.create(req('stays-put'), ctx);
    const failing = makeService({ pgAdmin: { ...pgAdmin, dropRoleAndDatabase: async () => { throw new Error('drop refused'); } } });
    const e = await rejection(failing.remove('stays-put', 'stays-put', ctx));
    expect(e).toMatchObject({ status: 500, code: 'delete_failed' });
    expect(e.message).toBe('Couldn’t delete the project: drop refused');
    expect(await repo.getReady('stays-put')).not.toBeNull();
    expect(await exists('db', 'stays_put')).toBe(true);
    expect((await meta.query("select 1 from audit_log where target = 'stays-put' and action = 'project.deleted'")).rowCount).toBe(0);
  });

  it('remove: database dropped but a later step fails keeps the row deleting, audits, throws', async () => {
    await service.create(req('half-gone'), ctx);
    const failing = makeService({
      pgAdmin: {
        ...pgAdmin,
        dropRoleAndDatabase: async (pool, p) => {
          await pool.query(`drop database ${p.db} with (force)`);
          throw new Error('role drop failed');
        },
      },
    });
    const e = await rejection(failing.remove('half-gone', 'half-gone', ctx));
    expect(e).toMatchObject({ status: 500, code: 'delete_failed' });
    expect(await rowStatus('half-gone')).toBe('deleting');
    expect((await meta.query("select 1 from audit_log where target = 'half-gone' and action = 'project.deleted'")).rowCount).toBe(1);
    await service.recoverInterrupted();
    expect(await rowStatus('half-gone')).toBeUndefined();
    expect(await exists('role', 'half_gone')).toBe(false);
  });

  it('delete drops database and role after the typed name matches', async () => {
    await service.create({ name: 'doomed-app', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx);
    await service.remove('doomed-app', 'doomed-app', ctx);
    expect((await pools.get(18).query("select 1 from pg_database where datname = 'doomed_app'")).rowCount).toBe(0);
    expect((await pools.get(18).query("select 1 from pg_roles where rolname = 'doomed_app'")).rowCount).toBe(0);
    expect(await repo.getReady('doomed-app')).toBeNull();
  });

  it('delete refuses a wrong confirmation', async () => {
    await service.create({ name: 'kept-app', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx);
    const e = await rejection(service.remove('kept-app', 'kept', ctx));
    expect(e).toMatchObject({ status: 400, code: 'confirm_mismatch', message: 'Type the project name to confirm.' });
    expect(await repo.getReady('kept-app')).not.toBeNull();
    expect((await pools.get(18).query("select 1 from pg_database where datname = 'kept_app'")).rowCount).toBe(1);
  });

  it('delete of an unknown project is not_found', async () => {
    expect(await rejection(service.remove('ghost-app', 'ghost-app', ctx))).toMatchObject({ status: 404, code: 'not_found' });
  });

  it('writes project.created and project.deleted audit rows without secrets', async () => {
    const { password } = await service.create({ name: 'audited-app', majorVersion: 18, backupsEnabled: true, internetAccess: false }, ctx);
    await service.remove('audited-app', 'audited-app', ctx);
    const { rows } = await meta.query(
      "select action, target, ip, detail from audit_log where target = 'audited-app' order by id",
    );
    expect(rows.map((r) => r.action)).toEqual(['project.created', 'project.deleted']);
    expect(rows[0]).toMatchObject({ ip: '203.0.113.9', detail: { majorVersion: 18, internetAccess: false } });
    expect(rows[1].ip).toBe('203.0.113.9');
    expect(JSON.stringify(rows.map((r) => r.detail))).not.toContain(password);
  });
});

describe('ProjectRepo', () => {
  it('lists only ready projects, counts per server, and lists internet projects per major', async () => {
    const server = (await registry.managedServer(17))!;
    const row = await repo.insertCreating({
      name: 'half-made', displayName: 'half-made', serverId: server.id, dbName: 'half_made', roleName: 'half_made',
      internetAccess: true, backupsEnabled: true, connectionLimit: 40, editorTimeoutSeconds: 60, retentionDays: 14,
    });
    expect((await repo.listReady()).map((r) => r.name)).not.toContain('half-made');
    expect(await repo.getReady('half-made')).toBeNull();
    expect(await repo.internetProjects(17)).toEqual([]);
    await repo.markReady(row.id, 'pw');
    expect(await repo.internetProjects(17)).toEqual([{ dbName: 'half_made', roleName: 'half_made' }]);
    expect(await repo.internetProjects(18)).toEqual([]);
    expect((await repo.countByServer()).get(server.id)).toBeGreaterThanOrEqual(2);
    await repo.update(row.id, { retentionDays: 30, internetAccess: false });
    expect(await repo.getReady('half-made')).toMatchObject({ retentionDays: 30, internetAccess: false });
    await repo.delete(row.id);
    expect(await repo.getReady('half-made')).toBeNull();
  });
});
