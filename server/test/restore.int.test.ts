import { createHash } from 'node:crypto';
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Network, type StartedNetwork } from 'testcontainers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { RestoreJobView, VpsStats } from '@basalt/shared';
import { localStamp } from '../src/backups/keys.js';
import { LocalStore } from '../src/backups/local-store.js';
import { ObjectStore } from '../src/backups/object-store.js';
import type { PgTool, PgTools } from '../src/backups/pg-tools.js';
import { JobQueue, primaryClient } from '../src/backups/queue.js';
import { BackupRepo, RestoreJobRepo } from '../src/backups/repo.js';
import { RestoreService, type RestoreServiceOptions } from '../src/backups/restore.js';
import { BackupService, type BackupServiceOptions } from '../src/backups/service.js';
import { BackupSettings } from '../src/backups/settings.js';
import type { Config } from '../src/config.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { HbaManager } from '../src/hba/manager.js';
import type { VpsSource } from '../src/http/app.js';
import { createDatabaseFor, databaseExists, dbOrRoleExists } from '../src/projects/pg-admin.js';
import { ProjectRepo, type ProjectRow } from '../src/projects/repo.js';
import { ProjectService } from '../src/projects/service.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { ServerRegistry } from '../src/servers/registry.js';
import { SettingsRepo } from '../src/settings/settings-repo.js';
import { testConfig } from './helpers/app.js';
import { DockerPgTools } from './helpers/docker-pg-tools.js';
import { startMinio, type TestMinio } from './helpers/minio.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const ctx = { ip: '203.0.113.7' };
const REPLACE_SHOP = { mode: 'replace', confirmName: 'shop' } as const;

let network: StartedNetwork;
let pg17: TestPg;
let pg18: TestPg;
let minio: TestMinio;
let meta: pg.Pool;
let config: Config;
let pools: AdminPools;
let registry: ServerRegistry;
let repo: BackupRepo;
let jobs: RestoreJobRepo;
let projectRepo: ProjectRepo;
let settingsRepo: SettingsRepo;
let backupSettings: BackupSettings;
let tools: DockerPgTools;
let queue: JobQueue;
let root: string;
let local: LocalStore;
let backupOptions: BackupServiceOptions;
let backups: BackupService;
let projects: ProjectService;
let restores: RestoreService;
let shop: ProjectRow;
let shopPassword: string;
let legacy: ProjectRow;
let legacyPassword: string;

/** The VPS as the stats sampler sees it: plenty of free disk unless a test says otherwise. */
function fakeVps(freeBytes: number, totalBytes = 100 * GiB): VpsSource {
  const stats: VpsStats = {
    cpuPercent: null, memTotalBytes: null, memUsedBytes: null, diskTotalBytes: totalBytes, diskUsedBytes: totalBytes - freeBytes,
    sampledAt: new Date().toISOString(),
  };
  return { latest: () => stats };
}

function restoreService(over: Partial<RestoreServiceOptions> = {}): RestoreService {
  return new RestoreService({
    backups, repo, jobs, projects, projectRepo, tools, queue, pools, registry, settings: settingsRepo,
    vps: fakeVps(50 * GiB), meta, config, logger: quiet, local, ...over,
  });
}

/** The real tools, keeping the name of every tool started. */
function recordingTools(): { tools: PgTools; calls: () => PgTool[] } {
  const calls: PgTool[] = [];
  return { calls: () => [...calls], tools: { run: (tool, target, args) => { calls.push(tool); return tools.run(tool, target, args); } } };
}

type Via = 'pool' | 'client';

/**
 * The real admin pools, except that a statement `fails` picks is refused: run straight on the pool (`pool`), or in a
 * session taken from it (`client`, as swapDatabase does). `'after'` runs it, then reports an error (its reply lost).
 */
function faultyPools(fails: (sql: string, via: Via) => boolean | 'after'): AdminPools {
  type Queryable = { query: (sql: string, ...rest: unknown[]) => Promise<unknown> };
  const guard = <T extends object>(target: T, via: Via): T => new Proxy(target, {
    get(t, prop) {
      if (prop === 'query') {
        return (sql: unknown, ...rest: unknown[]) => {
          const fault = typeof sql === 'string' ? fails(sql, via) : false;
          if (fault === true) return Promise.reject(new Error(`injected failure: ${String(sql)}`));
          const ran = (t as unknown as Queryable).query(sql as string, ...rest);
          return fault === 'after' ? ran.then(() => { throw new Error(`injected failure after: ${String(sql)}`); }) : ran;
        };
      }
      if (prop === 'connect') return async () => guard(await (t as unknown as pg.Pool).connect(), 'client');
      const v: unknown = Reflect.get(t, prop, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  return { get: (major: number) => guard(pools.get(major), 'pool') } as unknown as AdminPools;
}

const RENAME_RESTORED = /^ALTER DATABASE "basalt_restore_\d+" RENAME TO/;
const RENAME_OLD = /^ALTER DATABASE "basalt_old_\d+" RENAME TO/;

/** A port nothing listens on. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');

async function exists(p: string): Promise<boolean> {
  return stat(p).then(() => true, () => false);
}

/** Files directly in the backup folder whose name starts with `.restore-` (staged downloads). */
async function stagedFiles(): Promise<string[]> {
  return (await readdir(root)).filter((f) => f.startsWith('.restore-'));
}

function endpointOf(major: number) {
  return major === 17 ? pg17.endpoint : pg18.endpoint;
}

async function query<R extends pg.QueryResultRow>(
  major: number, database: string, user: string, password: string, sql: string,
): Promise<R[]> {
  const c = new pg.Client({ ...endpointOf(major), user, password, database });
  await c.connect();
  try {
    return (await c.query<R>(sql)).rows;
  } finally {
    await c.end();
  }
}

/** As a project's own login, in its own database. */
async function asProject<R extends pg.QueryResultRow>(p: ProjectRow, password: string, sql: string): Promise<R[]> {
  return query<R>(p.majorVersion, p.dbName, p.roleName, password, sql);
}

const asShop = (sql: string) => asProject(shop, shopPassword, sql);

async function asAdmin<R extends pg.QueryResultRow>(major: number, database: string, sql: string, params: unknown[] = []): Promise<R[]> {
  const c = new pg.Client({ ...endpointOf(major), user: pg18.user, password: pg18.password, database });
  await c.connect();
  try {
    return (await c.query<R>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

/** The rows, the view and the function at work in a project database, as one comparable value. */
async function contents(major: number, database: string): Promise<unknown> {
  return (await asAdmin(major, database, `
    select (select pg_catalog.count(*) from public.items) as items,
           (select pg_catalog.md5(pg_catalog.string_agg(i.id::text || ':' || i.name, ',' order by i.id)) from public.items i) as digest,
           (select pg_catalog.count(*) from public.expensive) as expensive`))[0];
}

/** Owner, whether it takes connections, and its grants. */
async function dbInfo(major: number, db: string): Promise<{ owner: string; allowconn: boolean; acl: string | null } | undefined> {
  return (await asAdmin<{ owner: string; allowconn: boolean; acl: string | null }>(major, 'postgres',
    'select pg_catalog.pg_get_userbyid(datdba) as owner, datallowconn as allowconn, datacl::text as acl from pg_catalog.pg_database where datname = $1',
    [db]))[0];
}

/** Restore's temporary databases on a server. */
async function tempDatabases(major: number): Promise<string[]> {
  const rows = await asAdmin<{ datname: string }>(major, 'postgres',
    "select datname from pg_catalog.pg_database where datname ~ '^basalt_(restore|old)_' order by 1");
  return rows.map((r) => r.datname);
}

async function settle(id: number, svc: RestoreService = restores): Promise<RestoreJobView> {
  for (let i = 0; i < 1800; i++) {
    const view = await svc.get(id);
    if (view.status !== 'running') return view;
    await sleep(100);
  }
  throw new Error(`restore ${id} still running`);
}

/** Whether the queue lets go of `key` within a while: a job settles in its row a moment before its queue turn ends. */
async function idle(key: string): Promise<boolean> {
  for (let i = 0; i < 1800 && queue.busy(key); i++) await sleep(100);
  return !queue.busy(key);
}

async function counts(): Promise<{ jobs: number; backups: number }> {
  const { rows } = await meta.query<{ jobs: string; backups: string }>(
    'select (select count(*) from restore_job) as jobs, (select count(*) from backup) as backups');
  return { jobs: Number(rows[0]!.jobs), backups: Number(rows[0]!.backups) };
}

async function audits(action: string): Promise<Array<{ target: string | null; ip: string | null; detail: unknown }>> {
  return (await meta.query('select target, ip, detail from audit_log where action = $1 order by id', [action])).rows;
}

async function useCloud(prefix: string): Promise<ObjectStore> {
  const remote = { ...minio.remote, prefix };
  await backupSettings.setStorage({
    mode: 's3', endpoint: remote.endpoint, region: remote.region, bucket: remote.bucket, prefix: remote.prefix,
    accessKeyId: remote.accessKeyId, secretAccessKey: remote.secretAccessKey, forcePathStyle: true,
  });
  return new ObjectStore(remote);
}

/** The project a restore into new made, with its stored password. */
async function made(view: RestoreJobView): Promise<{ project: ProjectRow; password: string }> {
  const project = await projectRepo.getReady(view.targetName);
  expect(project, view.targetName).not.toBeNull();
  return { project: project!, password: (await projectRepo.getPassword(project!.id))! };
}

beforeAll(async () => {
  network = await new Network().start();
  // One admin password for both servers: the tools and the pools use one.
  const password = `pw${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  [pg18, pg17, minio] = await Promise.all([
    startPg(18, password, { network, alias: 'pg18' }),
    startPg(17, password, { network, alias: 'pg17' }),
    startMinio(),
  ]);
  await ensureMetaDatabase(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  meta = createPool(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  await runMigrations(meta, MIGRATIONS_DIR);
  root = await mkdtemp(path.join(tmpdir(), 'basalt-restore-'));
  config = testConfig(pg18, {
    pgVersions: [17, 18], pgPrimaryVersion: 18, pgEndpoints: { 17: pg17.endpoint, 18: pg18.endpoint },
    pgPublishedPorts: { 17: 5417, 18: 5418 }, localBackupDir: root,
  });
  pools = new AdminPools(config);
  registry = new ServerRegistry(meta, config);
  await registry.syncManaged();
  repo = new BackupRepo(meta);
  jobs = new RestoreJobRepo(meta);
  projectRepo = new ProjectRepo(meta, config.secretKey);
  settingsRepo = new SettingsRepo(meta);
  backupSettings = new BackupSettings(meta, config.secretKey);
  tools = new DockerPgTools(network, (major) => `pg${major}`, password);
  queue = new JobQueue({ connectPrimary: primaryClient(config), logger: quiet });
  local = new LocalStore(root, { statfs: async () => ({ freeBytes: 500 * GiB, totalBytes: 1000 * GiB }) });
  backupOptions = {
    repo, projects: projectRepo, settings: backupSettings, tools, queue, meta, config, registry, pools, logger: quiet, local,
  };
  backups = new BackupService(backupOptions);
  const hba = new HbaManager({ store: null, pools, listInternetProjects: (m) => projectRepo.internetProjects(m), logger: quiet });
  projects = new ProjectService({ repo: projectRepo, settings: settingsRepo, pools, hba, meta, config, registry, backupSettings });
  restores = restoreService();

  const s = await projects.create({ name: 'shop', majorVersion: 18, internetAccess: false, backupsEnabled: true }, ctx);
  shop = s.project;
  shopPassword = s.password;
  await asShop(`
    create table items (id int primary key, name text not null);
    insert into items select i, 'item ' || i from generate_series(1, 3000) i;
    create view expensive as select id from items where id > 2500;
    create sequence order_no start 1000;
    create function next_order() returns bigint language plpgsql security definer set search_path = pg_catalog, public
      as $$ begin return nextval('public.order_no'); end $$;`);
  const l = await projects.create({ name: 'legacy', majorVersion: 17, internetAccess: false, backupsEnabled: true }, ctx);
  legacy = l.project;
  legacyPassword = l.password;
  await asProject(legacy, legacyPassword, `
    create table items (id int primary key, name text not null);
    insert into items select i, 'old item ' || i from generate_series(1, 700) i;
    create view expensive as select id from items where id > 600;`);
}, 240_000);

afterAll(async () => {
  projects?.close();
  await pools?.closeAll();
  await meta?.end();
  await Promise.all([pg18?.stop(), pg17?.stop(), minio?.stop()]);
  await network?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  // Nothing saved: the default, this VPS's folder.
  await meta.query("delete from setting where key = 'backup_storage'");
});

afterEach(async () => {
  // A test that failed may have left its job in the queue: let it finish, so it can't make the next test's busy.
  await idle('shop');
  await idle('legacy');
  // Projects that restores into new made: their names depend only on the backup's minute, so the next test's would clash.
  for (const p of await projectRepo.listReady()) {
    if (p.name.includes('-restore-')) await projects.remove(p.name, p.name, ctx);
  }
});

// Each restore starts the tool containers a few times over: slow on a loaded Docker VM.
describe('RestoreService', { timeout: 300_000 }, () => {
  it("restore into new creates <name>-restore-<yyyymmdd>-<hhmm> with the backup's rows and its own password", async () => {
    const backup = await backups.backupProject(shop, 'manual');
    const atBackup = await contents(18, 'shop');
    await asShop("insert into public.items values (900001, 'after the backup')");
    const name = `shop-restore-${localStamp(backup.startedAt)}`;

    const view = await restores.start(backup.id, { mode: 'new' }, ctx);
    expect(view).toMatchObject({
      mode: 'new', status: 'running', step: 'starting', targetName: name, error: null, finishedAt: null, preBackupId: null,
    });
    const done = await settle(view.id);
    expect(done).toMatchObject({ id: view.id, status: 'succeeded', step: 'done', error: null });
    expect(done.finishedAt).not.toBeNull();

    const { project, password } = await made(view);
    const defaults = await settingsRepo.getDefaults();
    expect(project).toMatchObject({
      name, displayName: name, majorVersion: 18, dbName: name.replaceAll('-', '_'), roleName: name.replaceAll('-', '_'),
      internetAccess: false, backupsEnabled: true, connectionLimit: defaults.connectionLimit, status: 'ready',
    });
    expect(password).not.toBe(shopPassword);
    // Its own login sees the backup's rows, not what came after; shop's login can't get in.
    expect((await asAdmin(18, project.dbName, 'select 1 as ok'))).toEqual([{ ok: 1 }]);
    expect(await contents(18, project.dbName)).toEqual(atBackup);
    expect(await asProject(project, password, 'select pg_catalog.count(*)::int as n from public.items where id = 900001')).toEqual([{ n: 0 }]);
    await expect(query(18, project.dbName, 'shop', shopPassword, 'select 1')).rejects.toThrow(/permission denied/);
    expect((await dbInfo(18, project.dbName))!.owner).toBe(project.roleName);

    const detail = { mode: 'new', backupId: backup.id, target: name };
    expect(await audits('restore.started')).toContainEqual({ target: name, ip: ctx.ip, detail });
    expect(await audits('restore.succeeded')).toContainEqual({ target: name, ip: ctx.ip, detail });
    // The restore's rows record it; no project.created row.
    expect((await audits('project.created')).map((a) => a.target)).not.toContain(name);

    // The same backup again: that name is taken.
    const before = await counts();
    await expect(restores.start(backup.id, { mode: 'new' }, ctx)).rejects.toMatchObject({ status: 409, code: 'name_taken' });
    expect(await counts()).toEqual(before);
  });

  it('restore into new on a newer major', async () => {
    const backup = await backups.backupProject(legacy, 'manual');
    expect(backup.majorVersion).toBe(17);
    const atBackup = await contents(17, 'legacy');

    // Onto Postgres 18, as asked.
    const view = await restores.start(backup.id, { mode: 'new', targetMajor: 18 }, ctx);
    expect(await settle(view.id)).toMatchObject({ status: 'succeeded', error: null });
    const first = await made(view);
    expect(first.project.majorVersion).toBe(18);
    expect(await contents(18, first.project.dbName)).toEqual(atBackup);
    expect(await asProject(first.project, first.password, 'select pg_catalog.current_setting(\'server_version_num\')::int / 10000 as major'))
      .toEqual([{ major: 18 }]);
    expect(await dbOrRoleExists(pools.get(17), first.project.dbName, first.project.roleName)).toBe(false);
    await projects.remove(first.project.name, first.project.name, ctx);

    // Asked for nothing while Postgres 17 is down: the smallest running version above it.
    const down17 = new AdminPools({ ...config, pgEndpoints: { ...config.pgEndpoints, 17: { host: '127.0.0.1', port: await closedPort() } } });
    try {
      const svc = restoreService({ pools: down17 });
      const fallback = await svc.start(backup.id, { mode: 'new' }, ctx);
      expect(await settle(fallback.id, svc)).toMatchObject({ status: 'succeeded' });
      expect((await made(fallback)).project.majorVersion).toBe(18);
    } finally {
      await down17.closeAll();
    }

    // Never onto an older version than the backup's, and never onto one that isn't there.
    const newer = await backups.backupProject(shop, 'manual');
    const before = await counts();
    await expect(restores.start(newer.id, { mode: 'new', targetMajor: 17 }, ctx)).rejects.toMatchObject({ status: 400 });
    await expect(restores.start(newer.id, { mode: 'new', targetMajor: 19 }, ctx))
      .rejects.toMatchObject({ status: 409, code: 'version_unavailable' });
    expect(await counts()).toEqual(before);
  });

  it('a SECURITY DEFINER function survives restore owned by the project role', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    const view = await restores.start(backup.id, { mode: 'new' }, ctx);
    expect(await settle(view.id)).toMatchObject({ status: 'succeeded' });
    const { project, password } = await made(view);

    expect(await asAdmin(18, project.dbName, `
      select p.prosecdef, pg_catalog.pg_get_userbyid(p.proowner) as owner
        from pg_catalog.pg_proc p where p.oid = 'public.next_order'::pg_catalog.regproc`))
      .toEqual([{ prosecdef: true, owner: project.roleName }]);
    // Everything of the project's own belongs to its role: nothing restored belongs to a superuser.
    const owners = await asAdmin<{ owner: string }>(18, project.dbName, `
      select distinct pg_catalog.pg_get_userbyid(c.relowner) as owner from pg_catalog.pg_class c
       where c.relnamespace = 'public'::pg_catalog.regnamespace
      union
      select distinct pg_catalog.pg_get_userbyid(p.proowner) from pg_catalog.pg_proc p
       where p.pronamespace = 'public'::pg_catalog.regnamespace`);
    expect(owners).toEqual([{ owner: project.roleName }]);
    // The function works for the new project's own login.
    expect(await asProject(project, password, 'select public.next_order() > 0 as ok')).toEqual([{ ok: true }]);
  });

  it("replace brings back the backup's rows and keeps the project's role and password", async () => {
    const backup = await backups.backupProject(shop, 'manual');
    const atBackup = await contents(18, 'shop');
    const infoBefore = await dbInfo(18, 'shop');
    await asShop("delete from public.items where id <= 10; insert into public.items values (900002, 'after the backup')");
    expect(await contents(18, 'shop')).not.toEqual(atBackup);
    // An app connected to the live database.
    const app = new pg.Client({ ...pg18.endpoint, user: 'shop', password: shopPassword, database: 'shop' });
    app.on('error', () => {});
    await app.connect();

    const view = await restores.start(backup.id, REPLACE_SHOP, ctx);
    expect(view).toMatchObject({ mode: 'replace', status: 'running', step: 'starting', targetName: 'shop' });
    const done = await settle(view.id);
    expect(done).toMatchObject({ status: 'succeeded', step: 'done', error: null });

    expect(await contents(18, 'shop')).toEqual(atBackup);
    const now = (await projectRepo.getReady('shop'))!;
    expect(now).toMatchObject({ id: shop.id, dbName: 'shop', roleName: 'shop', majorVersion: 18 });
    expect(await projectRepo.getPassword(shop.id)).toBe(shopPassword);
    expect(await asShop('select pg_catalog.count(*)::int as n from public.items where id = 900002')).toEqual([{ n: 0 }]);
    // Same owner, open for connections, same grants; nothing temporary left behind.
    expect(await dbInfo(18, 'shop')).toEqual(infoBefore);
    expect(infoBefore).toMatchObject({ owner: 'shop', allowconn: true });
    expect(await tempDatabases(18)).toEqual([]);
    // The app's session to the replaced database was ended.
    await expect(app.query('select 1')).rejects.toThrow();
    await app.end().catch(() => {});

    const detail = { mode: 'replace', backupId: backup.id, target: 'shop' };
    expect(await audits('restore.started')).toContainEqual({ target: 'shop', ip: ctx.ip, detail });
    expect(await audits('restore.succeeded')).toContainEqual({ target: 'shop', ip: ctx.ip, detail });
    expect(await idle('shop')).toBe(true);
  });

  it('replace takes a pre-restore backup first', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    await asShop("insert into public.items values (900003, 'only in the pre-restore backup')");
    const beforeReplace = await contents(18, 'shop');

    const view = await restores.start(backup.id, REPLACE_SHOP, ctx);
    const done = await settle(view.id);
    expect(done).toMatchObject({ status: 'succeeded', error: null });
    expect(done.preBackupId).not.toBeNull();
    // Taken inside the restore's own turn of the queue (inQueue): a second queue turn for shop would have been refused
    // as busy, and waiting for one would never end.
    const pre = (await repo.get(done.preBackupId!))!;
    expect(pre).toMatchObject({ kind: 'pre-restore', status: 'succeeded', projectId: shop.id, projectName: 'shop', location: 'local' });
    expect(pre.startedAt.getTime()).toBeGreaterThanOrEqual(new Date(view.startedAt).getTime());
    expect(await idle('shop')).toBe(true);

    // It holds the database as it was before the replace.
    const back = await restores.start(pre.id, { mode: 'new' }, ctx);
    expect(await settle(back.id)).toMatchObject({ status: 'succeeded' });
    expect(await contents(18, (await made(back)).project.dbName)).toEqual(beforeReplace);
  });

  it('a pre-restore backup that fails with any error fails the job and changes nothing', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    await asShop("insert into public.items values (900004, 'after the backup')");
    const atStart = await contents(18, 'shop');
    // Not a BackupFailed: the storage setting can't be read, so backupProject rejects before writing a row.
    const unreadable = { getStorage: async () => { throw new Error('the storage setting is unreadable'); } } as unknown as BackupSettings;
    const recording = recordingTools();
    const svc = restoreService({ backups: new BackupService({ ...backupOptions, settings: unreadable }), tools: recording.tools });
    const before = await counts();

    const done = await settle((await svc.start(backup.id, REPLACE_SHOP, ctx)).id, svc);
    expect(done).toMatchObject({ status: 'failed', step: 'pre-backup', preBackupId: null });
    expect(done.error).toMatch(/^The backup before the restore failed, so nothing was changed: the storage setting is unreadable/);
    expect(recording.calls()).toEqual([]);
    expect(await contents(18, 'shop')).toEqual(atStart);
    expect(await tempDatabases(18)).toEqual([]);
    expect((await counts()).backups).toBe(before.backups);
    expect(await audits('restore.failed')).toContainEqual({
      target: 'shop', ip: ctx.ip, detail: { mode: 'replace', backupId: backup.id, target: 'shop' },
    });
    expect(await idle('shop')).toBe(true);
  });

  it('replace keeps the live database when pg_restore fails', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    await asShop("insert into public.items values (900005, 'after the backup')");
    const atStart = await contents(18, 'shop');
    const infoBefore = await dbInfo(18, 'shop');
    // Corrupt the middle of the archive in place. The row's checksum is set to match, as for an archive that was
    // broken before it was hashed: the check before loading passes, and pg_restore itself fails.
    const file = path.join(root, backup.storageKey);
    const bytes = await readFile(file);
    const mid = Math.floor(bytes.length / 2);
    for (let i = mid - 64; i < mid + 64; i++) bytes[i] = bytes[i]! ^ 0xff;
    await writeFile(file, bytes);
    await meta.query('update backup set sha256 = $2 where id = $1', [backup.id, sha256(bytes)]);

    const done = await settle((await restores.start(backup.id, REPLACE_SHOP, ctx)).id);
    expect(done).toMatchObject({ status: 'failed', step: 'loading' });
    expect(done.error).toMatch(/^pg_restore failed: /);
    expect(await contents(18, 'shop')).toEqual(atStart);
    expect(await dbInfo(18, 'shop')).toEqual(infoBefore);
    expect(await tempDatabases(18)).toEqual([]);
    expect(await asShop('select 1 as ok')).toEqual([{ ok: 1 }]);
    // The safety backup was still taken.
    expect(await repo.get(done.preBackupId!)).toMatchObject({ kind: 'pre-restore', status: 'succeeded' });
  });

  it('a swap that fails puts the live database back and drops the restored copy', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    await asShop("insert into public.items values (900009, 'after the backup')");
    const atStart = await contents(18, 'shop');
    const infoBefore = await dbInfo(18, 'shop');
    const cases: Array<[string, (sql: string, via: Via) => boolean]> = [
      // The restored database can't take the live name: the swap renames the live one back itself.
      ['the second rename fails', (sql) => RENAME_RESTORED.test(sql)],
      // The swap's own way back fails too: the job puts it back in a session of its own.
      ['the swap can\'t undo itself', (sql, via) => RENAME_RESTORED.test(sql) || (via === 'client' && RENAME_OLD.test(sql))],
    ];
    for (const [what, fails] of cases) {
      const svc = restoreService({ pools: faultyPools(fails) });
      const done = await settle((await svc.start(backup.id, REPLACE_SHOP, ctx)).id, svc);
      expect(done, what).toMatchObject({ status: 'failed', step: 'swapping' });
      expect(done.error, what).toMatch(/^Couldn't swap in the restored database, so shop was left as it was: .*injected failure/);
      expect(await contents(18, 'shop'), what).toEqual(atStart);
      expect(await dbInfo(18, 'shop'), what).toEqual(infoBefore);
      expect(await tempDatabases(18), what).toEqual([]);
      expect(await asShop('select 1 as ok'), what).toEqual([{ ok: 1 }]);
    }
  });

  it('a swap that reports an error after its last rename went through counts as done', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    await asShop("insert into public.items values (900011, 'after the backup')");
    // The restored database took the live name, but the session failed before the reply came back.
    const svc = restoreService({ pools: faultyPools((sql, via) => (via === 'client' && RENAME_RESTORED.test(sql) ? 'after' : false)) });
    const done = await settle((await svc.start(backup.id, REPLACE_SHOP, ctx)).id, svc);
    expect(done).toMatchObject({ status: 'succeeded', step: 'done', error: null });
    expect(await asShop('select pg_catalog.count(*)::int as n from public.items where id = 900011')).toEqual([{ n: 0 }]);
    expect(await tempDatabases(18)).toEqual([]);
    expect((await dbInfo(18, 'shop'))!.allowconn).toBe(true);
  });

  it('a swap that leaves the live database renamed away stays running until startup recovery puts it back', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    await asShop("insert into public.items values (900010, 'after the backup')");
    const atStart = await contents(18, 'shop');
    const infoBefore = await dbInfo(18, 'shop');
    // Every way back fails (the server, say, went away mid-swap).
    const svc = restoreService({ pools: faultyPools((sql) => RENAME_RESTORED.test(sql) || RENAME_OLD.test(sql)) });
    const view = await svc.start(backup.id, REPLACE_SHOP, ctx);
    expect(await idle('shop')).toBe(true);
    // Not failed: a failed job is never looked at again, and the live database is still away.
    expect(await svc.get(view.id)).toMatchObject({ status: 'running', step: 'swapping' });
    expect(await databaseExists(pools.get(18), 'shop')).toBe(false);

    await restores.recoverInterrupted();
    expect(await svc.get(view.id)).toMatchObject({ status: 'failed', error: 'Interrupted by a restart' });
    expect(await dbInfo(18, 'shop')).toEqual(infoBefore);
    expect(await contents(18, 'shop')).toEqual(atStart);
    expect(await tempDatabases(18)).toEqual([]);
    expect(await asShop('select 1 as ok')).toEqual([{ ok: 1 }]);
  });

  it('replace with a checksum mismatch drops the temporary database and leaves live untouched', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    await asShop("insert into public.items values (900006, 'after the first backup')");
    const other = await backups.backupProject(shop, 'manual');
    const atStart = await contents(18, 'shop');
    // A different, valid archive in place of the backup's file.
    await copyFile(path.join(root, other.storageKey), path.join(root, backup.storageKey));
    const recording = recordingTools();
    const svc = restoreService({ tools: recording.tools });

    const done = await settle((await svc.start(backup.id, REPLACE_SHOP, ctx)).id, svc);
    expect(done).toMatchObject({ status: 'failed', step: 'loading' });
    expect(done.error).toMatch(/checksum/);
    // Found before pg_restore ran any of it.
    expect(recording.calls()).toEqual([]);
    expect(await contents(18, 'shop')).toEqual(atStart);
    expect(await tempDatabases(18)).toEqual([]);
    expect((await dbInfo(18, 'shop'))!.allowconn).toBe(true);
  });

  it('a cloud backup whose object was replaced by a different valid dump fails its checksum before any pg_restore runs', async () => {
    const bucket = await useCloud('tampered/');
    const backup = await backups.backupProject(shop, 'manual');
    expect(backup.location).toBe(bucket.location());
    await asShop("insert into public.items values (900007, 'after the first backup')");
    const other = await backups.backupProject(shop, 'manual');
    // Someone who can write to the bucket swaps the object for another valid archive.
    await bucket.put(backup.storageKey, await bucket.get(other.storageKey));
    const recording = recordingTools();
    const svc = restoreService({ tools: recording.tools });

    const view = await svc.start(backup.id, { mode: 'new' }, ctx);
    const done = await settle(view.id, svc);
    expect(done).toMatchObject({ status: 'failed', step: 'loading' });
    expect(done.error).toMatch(/checksum/);
    expect(recording.calls()).toEqual([]);
    // The new project is rolled back and the downloaded copy removed.
    expect(await projectRepo.getReady(view.targetName)).toBeNull();
    const dbName = view.targetName.replaceAll('-', '_');
    expect(await dbOrRoleExists(pools.get(18), dbName, dbName)).toBe(false);
    expect(await stagedFiles()).toEqual([]);
  });

  it("a pg_restore that can't start fails the job and leaves nothing behind", async () => {
    const backup = await backups.backupProject(shop, 'manual');
    const atStart = await contents(18, 'shop');
    // PgTools.run throws synchronously for a version without an endpoint or a refused database name.
    const svc = restoreService({ tools: { run: () => { throw new Error('No Postgres endpoint configured for version 18'); } } });
    const error = "pg_restore couldn't start: No Postgres endpoint configured for version 18";

    const replaced = await settle((await svc.start(backup.id, REPLACE_SHOP, ctx)).id, svc);
    expect(replaced).toMatchObject({ status: 'failed', step: 'loading', error });
    expect(await tempDatabases(18)).toEqual([]);
    expect(await contents(18, 'shop')).toEqual(atStart);

    const view = await svc.start(backup.id, { mode: 'new' }, ctx);
    expect(await settle(view.id, svc)).toMatchObject({ status: 'failed', step: 'loading', error });
    expect(await projectRepo.getReady(view.targetName)).toBeNull();
    const dbName = view.targetName.replaceAll('-', '_');
    expect(await dbOrRoleExists(pools.get(18), dbName, dbName)).toBe(false);
    expect(await idle('shop')).toBe(true);
  });

  it('replace is refused with not_enough_disk when the VPS has too little free space', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    const before = await counts();
    const err = await restoreService({ vps: fakeVps(200 * MiB) }).start(backup.id, REPLACE_SHOP, ctx).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 409, code: 'not_enough_disk' });
    // Both sizes: what is free, and the database's size × 1.2 + 256 MiB.
    expect((err as Error).message).toMatch(/: 200\.0 MiB free, 2\d\d\.\d MiB needed/);
    expect(await counts()).toEqual(before);
  });

  it("restoring from cloud storage is refused with not_enough_disk when the backup folder's disk can't hold the download", async () => {
    await useCloud('cramped/');
    const backup = await backups.backupProject(shop, 'manual');
    // 150 MiB free of 1000 MiB: any download would leave less than 15% free.
    const cramped = new LocalStore(root, { statfs: async () => ({ freeBytes: 150 * MiB, totalBytes: 1000 * MiB }) });
    const before = await counts();
    for (const req of [{ mode: 'new' } as const, REPLACE_SHOP]) {
      const err = await restoreService({ local: cramped }).start(backup.id, req, ctx).catch((e: unknown) => e);
      expect(err, req.mode).toMatchObject({ status: 409, code: 'not_enough_disk' });
      expect((err as Error).message).toMatch(/150\.0 MiB free, 15\d\.\d MiB needed/);
    }
    expect(await counts()).toEqual(before);
  });

  it('replace needs the exact project name, an idle project, a running server and a live project', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    const before = await counts();
    await expect(restores.start(backup.id, { mode: 'replace', confirmName: 'Shop' }, ctx))
      .rejects.toMatchObject({ status: 400, code: 'confirm_mismatch' });
    await expect(restores.start(backup.id, { mode: 'replace', confirmName: ' shop' }, ctx))
      .rejects.toMatchObject({ status: 400, code: 'confirm_mismatch' });
    await expect(restores.start(backup.id, { mode: 'replace' }, ctx)).rejects.toMatchObject({ status: 400, code: 'confirm_mismatch' });

    // A job holds shop in the queue: both modes are busy.
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const holding = queue.run('shop', () => held);
    try {
      await expect(restores.start(backup.id, REPLACE_SHOP, ctx)).rejects.toMatchObject({ status: 409, code: 'busy' });
      await expect(restores.start(backup.id, { mode: 'new' }, ctx)).rejects.toMatchObject({ status: 409, code: 'busy' });
    } finally {
      release();
      await holding;
    }

    // Postgres 18 down.
    const down = new AdminPools({ ...config, pgEndpoints: { ...config.pgEndpoints, 18: { host: '127.0.0.1', port: await closedPort() } } });
    try {
      await expect(restoreService({ pools: down }).start(backup.id, REPLACE_SHOP, ctx))
        .rejects.toMatchObject({ status: 409, code: 'version_unavailable' });
    } finally {
      await down.closeAll();
    }

    // The project is gone: only "as new" is left.
    const gone = await projects.create({ name: 'gone', majorVersion: 18, internetAccess: false, backupsEnabled: true }, ctx);
    const last = await backups.backupProject(gone.project, 'manual');
    await projects.remove('gone', 'gone', ctx);
    await expect(restores.start(last.id, { mode: 'replace', confirmName: 'gone' }, ctx))
      .rejects.toMatchObject({ status: 409, code: 'not_restorable' });
    expect((await counts()).jobs).toBe(before.jobs);
  });

  it('replace is refused as busy while the project is being changed; restore into new still works', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    const before = await counts();
    // A delete has begun: the project goes through `deleting` before its database is dropped.
    await projectRepo.setStatus(shop.id, 'deleting');
    try {
      const err = await restores.start(backup.id, REPLACE_SHOP, ctx).catch((e: unknown) => e);
      expect(err).toMatchObject({ status: 409, code: 'busy' });
      expect((err as Error).message).toMatch(/^shop is being changed right now/);
      expect(await counts()).toEqual(before);

      // Restoring into new doesn't need the source project to be ready.
      const view = await restores.start(backup.id, { mode: 'new' }, ctx);
      expect(await settle(view.id)).toMatchObject({ status: 'succeeded' });
    } finally {
      await projectRepo.setStatus(shop.id, 'ready');
    }
  });

  it('meta and failed backups are not restorable', async () => {
    const metaRow = await backups.backupMeta();
    expect(metaRow).toMatchObject({ kind: 'meta', status: 'succeeded' });
    const row = (over: { location?: string }) => repo.insertRunning({
      projectId: shop.id, projectName: 'shop', dbName: 'shop', roleName: 'shop', majorVersion: 18, kind: 'manual',
      location: over.location ?? 'local', storageKey: `projects/shop/2026-12-22T03-00-00Z-manual-${Date.now()}.dump`,
    });
    const failed = await repo.fail((await row({})).id, 'pg_dump failed: boom');
    const running = await row({});
    const previous = await repo.finish((await row({ location: 's3|https://gone.example.com|old-bucket|' })).id, { sizeBytes: 10, sha256: 'a'.repeat(64) });
    const before = await counts();

    for (const b of [metaRow, failed, running, previous]) {
      for (const req of [{ mode: 'new' } as const, REPLACE_SHOP]) {
        await expect(restores.start(b.id, req, ctx), `${b.kind}/${b.status}/${b.location}`)
          .rejects.toMatchObject({ status: 409, code: 'not_restorable' });
      }
    }
    await expect(restores.start(999_999, { mode: 'new' }, ctx)).rejects.toMatchObject({ status: 404, code: 'not_found' });
    await expect(restores.get(999_999)).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(await counts()).toEqual(before);
  });

  it('restore into new from a backup in cloud storage', async () => {
    const bucket = await useCloud('restore/');
    const backup = await backups.backupProject(shop, 'manual');
    expect(backup.location).toBe(bucket.location());
    const atBackup = await contents(18, 'shop');
    await asShop("insert into public.items values (900008, 'after the backup')");

    const view = await restores.start(backup.id, { mode: 'new' }, ctx);
    expect(await settle(view.id)).toMatchObject({ status: 'succeeded', error: null });
    const { project, password } = await made(view);
    expect(await contents(18, project.dbName)).toEqual(atBackup);
    expect(await asProject(project, password, 'select pg_catalog.count(*)::int as n from public.items where id = 900008')).toEqual([{ n: 0 }]);
    // The downloaded copy is gone.
    expect(await stagedFiles()).toEqual([]);
  });

  it('startup recovery puts the old database back after a crash mid-swap', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    const atStart = await contents(18, 'shop');
    const infoBefore = await dbInfo(18, 'shop');
    const admin = pools.get(18);
    // A replace that got as far as the swap's first rename when the process died.
    const job = await jobs.insert({ backupId: backup.id, mode: 'replace', sourceProjectId: shop.id, targetProjectId: shop.id, targetName: 'shop' });
    const tempDb = `basalt_restore_${job.id}`;
    const oldDb = `basalt_old_${job.id}`;
    await jobs.setStep(job.id, 'loading', { tempDb });
    await createDatabaseFor(admin, { db: tempDb, owner: 'shop' });
    await jobs.setStep(job.id, 'swapping', { oldDb });
    await admin.query('ALTER DATABASE shop WITH ALLOW_CONNECTIONS false');
    await admin.query(`ALTER DATABASE shop RENAME TO ${oldDb}`);
    // And a download it had staged.
    const staged = path.join(root, `.restore-${job.id}.partial`);
    await writeFile(staged, 'PGDMP half a download');
    expect(await databaseExists(admin, 'shop')).toBe(false);

    await restores.recoverInterrupted();
    expect(await dbInfo(18, 'shop')).toEqual(infoBefore);
    expect(await contents(18, 'shop')).toEqual(atStart);
    expect(await asShop('select 1 as ok')).toEqual([{ ok: 1 }]);
    expect(await tempDatabases(18)).toEqual([]);
    expect(await exists(staged)).toBe(false);
    expect(await jobs.get(job.id)).toMatchObject({ status: 'failed', error: 'Interrupted by a restart' });
    expect(await audits('restore.failed')).toContainEqual({
      target: 'shop', ip: null, detail: { mode: 'replace', backupId: backup.id, target: 'shop' },
    });
  });

  it('startup recovery drops the project an interrupted restore into new was loading', async () => {
    const backup = await backups.backupProject(shop, 'manual');
    const name = 'shop-restore-19991231-2359';
    const half = await projects.createForRestore({ name, majorVersion: 18 });
    const job = await jobs.insert({ backupId: backup.id, mode: 'new', sourceProjectId: shop.id, targetProjectId: null, targetName: name });
    await jobs.setStep(job.id, 'loading', { targetProjectId: half.project.id });

    await restores.recoverInterrupted();
    expect(await projectRepo.getReady(name)).toBeNull();
    expect(await dbOrRoleExists(pools.get(18), half.project.dbName, half.project.roleName)).toBe(false);
    expect(await jobs.get(job.id)).toMatchObject({ status: 'failed', error: 'Interrupted by a restart' });
    // shop itself is untouched.
    expect(await asShop('select 1 as ok')).toEqual([{ ok: 1 }]);
  });
});

describe('Postgres helpers', () => {
  it('temporary database names are refused unless they are basalt_restore_<n> or basalt_old_<n>', async () => {
    const admin = pools.get(18);
    for (const db of ['shop', 'basalt_restore_', 'basalt_restore_1x', 'basalt_old_1; drop', 'Basalt_old_1']) {
      await expect(createDatabaseFor(admin, { db, owner: 'shop' }), db).rejects.toThrow(/invalid/);
    }
    expect(await databaseExists(admin, 'shop')).toBe(true);
  });
});

