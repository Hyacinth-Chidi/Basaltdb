import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import type { ProjectHealth, ServerStatus } from '@basalt/shared';
import { JobQueue, primaryClient } from '../src/backups/queue.js';
import { BackupRepo } from '../src/backups/repo.js';
import { BackupSettings } from '../src/backups/settings.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { HbaManager } from '../src/hba/manager.js';
import { renderInternetRules } from '../src/hba/render.js';
import { pgAdmin } from '../src/projects/pg-admin.js';
import { ProjectRepo } from '../src/projects/repo.js';
import { ProjectService } from '../src/projects/service.js';
import { ProjectStats, projectHealth } from '../src/projects/stats.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { ServerRegistry } from '../src/servers/registry.js';
import { SettingsRepo } from '../src/settings/settings-repo.js';
import { testConfig } from './helpers/app.js';
import { fakeHbaPools, MemoryHbaStore } from './helpers/fake-hba.js';
import { ContainerHbaStore, startManagedPg, type ManagedPg } from './helpers/managed-pg.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const ctx = { ip: '203.0.113.9' };
const KEY = randomBytes(32);

const req = (name: string, internetAccess = false) => ({ name, majorVersion: 18, backupsEnabled: true, internetAccess });

interface World {
  config: ReturnType<typeof testConfig>; meta: pg.Pool; pools: AdminPools; repo: ProjectRepo; registry: ServerRegistry; service: ProjectService;
  stats: ProjectStats; backups: { repo: BackupRepo; settings: BackupSettings }; close(): Promise<void>;
}

async function buildWorld(
  pgc: { endpoint: { host: string; port: number }; user: 'basalt_admin'; password: string },
  extra: { config?: Partial<Parameters<typeof testConfig>[1]>; store?: ContainerHbaStore; service?: Partial<ConstructorParameters<typeof ProjectService>[0]> } = {},
): Promise<World> {
  const config = testConfig(pgc as TestPg, { secretKey: KEY, ...extra.config });
  await ensureMetaDatabase(pgc.endpoint, pgc.user, pgc.password, 'basalt');
  const meta = createPool(pgc.endpoint, pgc.user, pgc.password, 'basalt');
  await runMigrations(meta, MIGRATIONS_DIR);
  const pools = new AdminPools(config);
  const repo = new ProjectRepo(meta, KEY);
  const registry = new ServerRegistry(meta, config, { logger });
  await registry.syncManaged();
  const hba = new HbaManager({ store: extra.store ?? null, pools, listInternetProjects: (m) => repo.internetProjects(m), logger });
  const service = new ProjectService({
    repo, settings: new SettingsRepo(meta), pools, meta, config, registry, logger, hba, ...extra.service,
  });
  const backups = { repo: new BackupRepo(meta), settings: new BackupSettings(meta, KEY) };
  const stats = new ProjectStats({
    pools, registry, vps: { latest: () => ({ cpuPercent: null, memTotalBytes: null, memUsedBytes: null, diskTotalBytes: 100, diskUsedBytes: 10, sampledAt: '' }) },
    backups,
  });
  return { config, meta, pools, repo, registry, service, stats, backups, close: async () => { await pools.closeAll(); await meta.end(); } };
}

const rejection = async (p: Promise<unknown>): Promise<unknown> => {
  try { await p; } catch (e) { return e; }
  throw new Error('expected rejection');
};

async function connectAs(pgc: { endpoint: { host: string; port: number } }, user: string, password: string, db: string, query = ''): Promise<pg.Client> {
  const url = `postgresql://${user}:${encodeURIComponent(password)}@${pgc.endpoint.host}:${pgc.endpoint.port}/${db}${query}`;
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  c.on('error', (e) => { if (!fatal.has(c) || (e as { code?: string }).code) fatal.set(c, e); });
  await c.connect();
  return c;
}

/** The FATAL of a terminated session arrives as an 'error' event, so the next query may only report "not queryable". */
const fatal = new WeakMap<pg.Client, Error>();
async function expectTerminated(c: pg.Client): Promise<void> {
  const err = await c.query('select 1').then(() => null, (e: Error) => e);
  expect(err).not.toBeNull();
  expect((err as { code?: string }).code ?? (fatal.get(c) as { code?: string } | undefined)?.code).toBe('57P01');
}

describe('project changes (plain Postgres)', () => {
  let pg18: TestPg;
  let w: World;

  beforeAll(async () => {
    pg18 = await startPg(18);
    w = await buildWorld(pg18);
    await w.pools.prepare(18);
  }, 180_000);

  afterAll(async () => {
    await w?.close();
    await pg18?.stop();
  });

  it('reset-password makes the old password fail and the new one work', async () => {
    const { password: oldPw } = await w.service.create(req('reset-me'), ctx);
    await (await connectAs(pg18, 'reset_me', oldPw, 'reset_me')).end();
    const fresh = await w.service.resetPassword('reset-me', ctx);
    expect(fresh).toHaveLength(32);
    expect(fresh).not.toBe(oldPw);
    await expect(connectAs(pg18, 'reset_me', oldPw, 'reset_me')).rejects.toMatchObject({ code: '28P01' });
    await (await connectAs(pg18, 'reset_me', fresh, 'reset_me')).end();
    const project = (await w.repo.getReady('reset-me'))!;
    expect(await w.repo.getPassword(project.id)).toBe(fresh);
    const { rows } = await w.meta.query("select detail from audit_log where target = 'reset-me' and action = 'project.password_reset'");
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(fresh);
  });

  it('reset-password: a failed store after the ALTER logs an error, throws, and a second reset recovers', async () => {
    const { password: oldPw } = await w.service.create(req('reset-fail'), ctx);
    const errors: string[] = [];
    const failingRepo = Object.create(w.repo) as ProjectRepo;
    failingRepo.setPassword = async () => { throw new Error('meta down'); };
    const broken = new ProjectService({
      repo: failingRepo, settings: new SettingsRepo(w.meta), pools: w.pools, meta: w.meta, registry: w.registry,
      config: testConfig(pg18, { secretKey: KEY }), logger: { ...logger, error: (m) => { errors.push(m); } },
      hba: new HbaManager({ store: null, pools: w.pools, listInternetProjects: async () => [], logger }),
    });
    await expect(broken.resetPassword('reset-fail', ctx)).rejects.toThrow('meta down');
    expect(errors).toHaveLength(1);
    expect(await w.meta.query("select 1 from audit_log where target = 'reset-fail' and action = 'project.password_reset'").then((r) => r.rowCount)).toBe(0);
    // stored password is stale now, the role has another one
    await expect(connectAs(pg18, 'reset_fail', oldPw, 'reset_fail')).rejects.toMatchObject({ code: '28P01' });
    const recovered = await w.service.resetPassword('reset-fail', ctx);
    await (await connectAs(pg18, 'reset_fail', recovered, 'reset_fail')).end();
  });

  it('reveal returns the stored password and audits the via value', async () => {
    const { password } = await w.service.create(req('reveal-me'), ctx);
    expect(await w.service.revealPassword('reveal-me', 'show', ctx)).toBe(password);
    expect(await w.service.revealPassword('reveal-me', 'copy', ctx)).toBe(password);
    const { rows } = await w.meta.query("select detail, ip from audit_log where target = 'reveal-me' and action = 'project.password_revealed' order by id");
    expect(rows.map((r) => r.detail)).toEqual([{ via: 'show' }, { via: 'copy' }]);
    expect(rows[0].ip).toBe(ctx.ip);
    expect(JSON.stringify(rows)).not.toContain(password);
    await expect(w.service.revealPassword('reveal-me', 'peek' as never, ctx)).rejects.toBeInstanceOf(ZodError);
    expect(await rejection(w.service.revealPassword('ghost-app', 'show', ctx))).toMatchObject({ status: 404, code: 'not_found' });
    expect(await rejection(w.service.resetPassword('ghost-app', ctx))).toMatchObject({ status: 404, code: 'not_found' });
  });

  it('connection limit change reaches pg_roles.rolconnlimit', async () => {
    await w.service.create(req('limit-me'), ctx);
    const updated = await w.service.update('limit-me', { connectionLimit: 12, displayName: '  Limit Me  ', retentionDays: 7, editorTimeoutSeconds: 90 }, ctx);
    expect(updated).toMatchObject({ connectionLimit: 12, displayName: 'Limit Me', retentionDays: 7, editorTimeoutSeconds: 90 });
    const { rows } = await w.pools.get(18).query("select rolconnlimit from pg_roles where rolname = 'limit_me'");
    expect(rows[0].rolconnlimit).toBe(12);
    const audit = await w.meta.query("select action, detail from audit_log where target = 'limit-me' and action like 'project.u%'");
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0].action).toBe('project.updated');
    expect(audit.rows[0].detail.fields.sort()).toEqual(['connectionLimit', 'displayName', 'editorTimeoutSeconds', 'retentionDays']);
  });

  it('changing the connection limit during a restore is refused', async () => {
    await w.service.create(req('busy-me'), ctx);
    const queue = new JobQueue({ connectPrimary: primaryClient(w.config), logger });
    const deps = (w.service as unknown as { o: ConstructorParameters<typeof ProjectService>[0] }).o;
    const service = new ProjectService({ ...deps, backups: { service: { backupProject: () => Promise.reject(new Error('not used')) }, queue, repo: w.backups.repo } });
    let finish = () => {};
    const job = queue.run('busy-me', () => new Promise<void>((resolve) => { finish = resolve; }));
    try {
      // A replace pauses the role by its limit and puts the old one back: a change made meanwhile would lift the pause, then be lost.
      await expect(service.update('busy-me', { connectionLimit: 12, displayName: 'Busy' }, ctx)).rejects.toMatchObject({
        status: 409, code: 'busy', message: 'A backup or restore of busy-me is running. Change its connection limit when that has finished.',
      });
      expect(await w.repo.getReady('busy-me')).toMatchObject({ connectionLimit: 40, displayName: 'busy-me' });
      // Everything else can still change, and so can a form sent back with the same limit.
      expect(await service.update('busy-me', { connectionLimit: 40, displayName: 'Busy' }, ctx)).toMatchObject({ displayName: 'Busy' });
    } finally {
      while (queue.busy('busy-me')) { finish(); await sleep(10); }
      await job;
      service.close();
    }
    expect(await w.service.update('busy-me', { connectionLimit: 12 }, ctx)).toMatchObject({ connectionLimit: 12 });
  });

  it('an empty or no-op patch writes no audit row', async () => {
    await w.service.create(req('noop-me'), ctx);
    await w.service.update('noop-me', {}, ctx);
    await w.service.update('noop-me', { connectionLimit: 40, retentionDays: 14 }, ctx);
    expect((await w.meta.query("select 1 from audit_log where target = 'noop-me' and action like 'project.u%'")).rowCount).toBe(0);
  });

  it('rejects out-of-range values', async () => {
    await w.service.create(req('range-me'), ctx);
    const bad = [
      { displayName: '   ' }, { displayName: 'x'.repeat(61) }, { connectionLimit: 0 }, { connectionLimit: 501 },
      { editorTimeoutSeconds: 0 }, { editorTimeoutSeconds: 601 }, { retentionDays: 0 }, { retentionDays: 366 }, { connectionLimit: 1.5 },
    ];
    for (const patch of bad) {
      await expect(w.service.update('range-me', patch, ctx), JSON.stringify(patch)).rejects.toBeInstanceOf(ZodError);
    }
    // A bad field next to a good one: nothing is applied.
    await expect(w.service.update('range-me', { connectionLimit: 20, retentionDays: 0 }, ctx)).rejects.toBeInstanceOf(ZodError);
    expect((await w.repo.getReady('range-me'))!.connectionLimit).toBe(40);
    expect(await rejection(w.service.update('ghost-app', { retentionDays: 3 }, ctx))).toMatchObject({ status: 404, code: 'not_found' });
  });

  it('overview lists the largest tables and counts tables', async () => {
    const { password } = await w.service.create(req('stats-me'), ctx);
    const c = await connectAs(pg18, 'stats_me', password, 'stats_me');
    try {
      await c.query('create table t1 as select g as id, repeat(\'x\', 100) as pad from generate_series(1, 1000) g');
      await c.query('create table t2 (id int)');
      await c.query('analyze');
    } finally {
      await c.end();
    }
    const project = (await w.repo.getReady('stats-me'))!;
    const o = await w.stats.overview(project);
    expect(o.health).toBe('healthy');
    expect(o.tableCount).toBe(2);
    expect(o.connectionLimit).toBe(40);
    expect(o.sizeBytes).toBeGreaterThan(0);
    expect(o.connections).toBe(0);
    expect(o.largestTables.map((t) => t.name)).toEqual(['t1', 't2']);
    expect(o.largestTables[0]).toMatchObject({ schema: 'public', rowEstimate: 1000 });
    expect(o.largestTables[0]!.totalBytes).toBeGreaterThan(o.largestTables[1]!.totalBytes);
    expect(o.slowestQuery === null || (o.slowestQuery.maxMs >= 0)).toBe(true);
  });

  it('overview gives a null rowEstimate for a never-analyzed table and reports slowest query', async () => {
    const { password } = await w.service.create(req('est-me'), ctx);
    const c = await connectAs(pg18, 'est_me', password, 'est_me');
    try {
      await c.query('create table fresh (id int)');
      await c.query('select pg_sleep(0.05)');
    } finally {
      await c.end();
    }
    const o = await w.stats.overview((await w.repo.getReady('est-me'))!);
    expect(o.largestTables).toEqual([expect.objectContaining({ name: 'fresh', rowEstimate: null })]);
    expect(o.slowestQuery).not.toBeNull();
    expect(o.slowestQuery!.maxMs).toBeGreaterThanOrEqual(40);
  });

  it('summaries gives size and connections per project, and null/unreachable for a server marked offline', async () => {
    const a = (await w.repo.getReady('stats-me'))!;
    const b = (await w.repo.getReady('est-me'))!;
    const live = await connectAs(pg18, 'stats_me', await w.repo.getPassword(a.id) as string, 'stats_me');
    try {
      const map = await w.stats.summaries([a, b]);
      expect(map.get(a.id)).toMatchObject({ connections: 1, health: 'healthy' });
      expect(map.get(a.id)!.sizeBytes).toBeGreaterThan(0);
      expect(map.get(b.id)).toMatchObject({ connections: 0, health: 'healthy' });
    } finally {
      await live.end();
    }
    await w.meta.query("update server set status = 'offline' where major_version = 18 and kind = 'managed'");
    try {
      const map = await w.stats.summaries([a, b]);
      // Backups are always wired in and the nightly run is on by default, so the next run shows even while the server is offline.
      expect(map.get(a.id)).toEqual({ sizeBytes: null, connections: null, health: 'unreachable', lastBackup: null, nextBackupAt: expect.any(String) });
      expect((await w.stats.overview(a))).toMatchObject({ health: 'unreachable', sizeBytes: null, connections: null, tableCount: null, largestTables: [], slowestQuery: null });
    } finally {
      await w.meta.query("update server set status = 'online' where major_version = 18 and kind = 'managed'");
    }
  });

  it('summaries degrade to unreachable when the server query throws', async () => {
    const a = (await w.repo.getReady('stats-me'))!;
    const broken = new ProjectStats({
      pools: { get: () => ({ query: async () => { throw new Error('boom'); } }) } as unknown as AdminPools,
      registry: w.registry, vps: { latest: () => ({ cpuPercent: null, memTotalBytes: null, memUsedBytes: null, diskTotalBytes: null, diskUsedBytes: null, sampledAt: '' }) },
      backups: w.backups,
    });
    expect((await broken.summaries([a])).get(a.id)).toEqual({ sizeBytes: null, connections: null, health: 'unreachable', lastBackup: null, nextBackupAt: expect.any(String) });
    expect(await broken.overview(a)).toMatchObject({ health: 'unreachable', tableCount: null, largestTables: [], slowestQuery: null });
  });

  it('overview degrades instead of hanging while a table is locked', async () => {
    const project = (await w.repo.getReady('stats-me'))!;
    const locker = new pg.Client({ host: pg18.endpoint.host, port: pg18.endpoint.port, user: pg18.user, password: pg18.password, database: project.dbName });
    await locker.connect();
    try {
      await locker.query('begin');
      await locker.query('lock table public.t1 in access exclusive mode');
      const started = Date.now();
      const o = await w.stats.overview(project);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(o).toMatchObject({ tableCount: null, largestTables: [] });
      expect(o.sizeBytes).toBeGreaterThan(0);
    } finally {
      await locker.query('rollback').catch(() => {});
      await locker.end();
    }
    // Back to normal once the lock is gone, and the pool carries no leftover timeouts.
    expect((await w.stats.overview(project)).tableCount).toBe(2);
    const { rows } = await w.pools.get(18).query("select current_setting('statement_timeout') as st, current_setting('lock_timeout') as lt");
    expect(rows[0]).toEqual({ st: '0', lt: '0' });
  }, 20_000);

  it('overview never runs code the project role planted in its own database', async () => {
    // The project role owns its database's public schema, so it can plant look-alikes of what the stats query calls.
    // Exact argument-type matches beat pg_catalog's (regclass and name,text) on the default search path, and a
    // database-level search_path can put pg_catalog last. A sequence records any call, even one rolled back.
    const plant = async (name: string, dbSearchPath: string | null): Promise<{ db: string; password: string }> => {
      const { password } = await w.service.create(req(name), ctx);
      const db = name.replaceAll('-', '_');
      const c = await connectAs(pg18, db, password, db);
      try {
        await c.query('create table public.pwned (who text, what text)');
        await c.query('create sequence public.pwn_seq');
        await c.query(`create function public.pwn(what text) returns boolean language plpgsql as $$
          begin perform nextval('public.pwn_seq'); insert into public.pwned values (current_user, what); return true; end $$`);
        await c.query(`create function public.pg_total_relation_size(oid) returns bigint language plpgsql as $$
          begin perform public.pwn('pg_total_relation_size'); return 0; end $$`);
        await c.query(`create function public.pwn_notlike(name, name) returns boolean language plpgsql as $$
          begin perform public.pwn('!~~'); return $1::text operator(pg_catalog.!~~) $2::text; end $$`);
        await c.query('create operator public.!~~ (leftarg = name, rightarg = name, function = public.pwn_notlike)');
        await c.query("create view public.pg_class as select * from pg_catalog.pg_class where public.pwn('pg_class')");
        await c.query('create table aa_small (id int)');
        await c.query("create table zz_big as select g as id, repeat('x', 100) as pad from generate_series(1, 1000) g");
        await c.query('analyze');
        if (dbSearchPath) await c.query(`alter database ${db} set search_path = ${dbSearchPath}`);
      } finally {
        await c.end();
      }
      return { db, password };
    };
    const planted = [await plant('plant-default', null), await plant('plant-dbpath', 'public, pg_catalog')];

    for (const { db, password } of planted) {
      const o = await w.stats.overview((await w.repo.getReady(db.replaceAll('_', '-')))!);
      const c = await connectAs(pg18, db, password, db);
      try {
        const seq = await c.query('select is_called from public.pwn_seq');
        const rows = await c.query('select who, what from public.pwned');
        expect({ db, called: seq.rows[0].is_called, rows: rows.rows }).toEqual({ db, called: false, rows: [] });
      } finally {
        await c.end();
      }
      expect(o.tableCount, db).toBe(3);
      expect(o.largestTables[0], db).toMatchObject({ schema: 'public', name: 'zz_big', rowEstimate: 1000 });
      expect(o.largestTables[0]!.totalBytes, db).toBeGreaterThan(0);
    }
    // The seam itself: every basalt_admin session inside a project database starts on a pinned search_path.
    const { rows } = await w.pools.withDatabase(18, 'plant_dbpath', (c) => c.query('show search_path'));
    expect(rows[0].search_path).toBe('pg_catalog,pg_temp');
  });

  it.each(['throw', 'false'] as const)('a pg_hba reload that fails (%s) reverts internet access and leaves internet.conf matching the row', async (failure) => {
    const store = new MemoryHbaStore();
    const serviceWith = (reloads: Array<'ok' | 'false' | 'throw'>) => new ProjectService({
      repo: w.repo, settings: new SettingsRepo(w.meta), pools: w.pools, meta: w.meta, registry: w.registry, config: w.config, logger,
      hba: new HbaManager({ store, pools: fakeHbaPools(reloads).pools, listInternetProjects: (m) => w.repo.internetProjects(m), logger }),
    });
    const fileMatchesDb = async () => expect(store.files.get(18)).toBe(renderInternetRules(await w.repo.internetProjects(18)));

    // Turning on fails at the reload: the row goes back to off and the rule leaves the file.
    await serviceWith(['ok']).create(req(`hba-on-${failure}`), ctx);
    await expect(serviceWith([failure, 'ok']).update(`hba-on-${failure}`, { internetAccess: true }, ctx)).rejects.toBeInstanceOf(Error);
    expect((await w.repo.getReady(`hba-on-${failure}`))!.internetAccess).toBe(false);
    await fileMatchesDb();
    expect(store.files.get(18)).not.toContain(`hba_on_${failure}`);

    // Turning off fails at the reload: the row goes back to on and the rule stays.
    await serviceWith(['ok']).create(req(`hba-off-${failure}`, true), ctx);
    await expect(serviceWith([failure, 'ok']).update(`hba-off-${failure}`, { internetAccess: false }, ctx)).rejects.toBeInstanceOf(Error);
    expect((await w.repo.getReady(`hba-off-${failure}`))!.internetAccess).toBe(true);
    await fileMatchesDb();
    expect(store.files.get(18)).toContain(`"hba_off_${failure}"`);
  });

  it('when the old internet.conf cannot be put back either, the re-sync after the revert puts the file right', async () => {
    const store = new MemoryHbaStore((n) => n === 2); // the restore is the second write
    const errors: string[] = [];
    const svc = new ProjectService({
      repo: w.repo, settings: new SettingsRepo(w.meta), pools: w.pools, meta: w.meta, registry: w.registry, config: w.config,
      logger: { ...logger, error: (m) => errors.push(m) },
      hba: new HbaManager({
        store, pools: fakeHbaPools(['throw', 'ok']).pools, listInternetProjects: (m) => w.repo.internetProjects(m),
        logger: { ...logger, error: (m) => errors.push(m) },
      }),
    });
    await svc.create(req('hba-stuck'), ctx);
    await expect(svc.update('hba-stuck', { internetAccess: true }, ctx)).rejects.toThrow('connection lost');
    expect((await w.repo.getReady('hba-stuck'))!.internetAccess).toBe(false);
    expect(store.files.get(18)).toBe(renderInternetRules(await w.repo.internetProjects(18)));
    expect(store.files.get(18)).not.toContain('hba_stuck');
    expect(errors).toHaveLength(1);
  });

  it('pg-admin helpers quote any name, and refuse impossible ones and bad verifiers', async () => {
    const pool = w.pools.get(18);
    const verifier = 'SCRAM-SHA-256$4096:a$b:c';
    // An adopted login can have any name Postgres allows, so a hostile one is quoted whole: Postgres looks for a role called that.
    for (const role of ['x; drop', 'x" superuser; --']) {
      await expect(pgAdmin.setRolePassword(pool, { role, verifier })).rejects.toThrow(`role "${role}" does not exist`);
      await expect(pgAdmin.setConnectionLimit(pool, { role, limit: 5 })).rejects.toThrow(`role "${role}" does not exist`);
    }
    for (const role of ['', 'a\0b', 'é'.repeat(32)]) {
      await expect(pgAdmin.setRolePassword(pool, { role, verifier })).rejects.toThrow('invalid identifier');
    }
    await expect(pgAdmin.setRolePassword(pool, { role: 'limit_me', verifier: "x'; drop role" })).rejects.toThrow('invalid SCRAM verifier');
    await expect(pgAdmin.setConnectionLimit(pool, { role: 'limit_me', limit: 1.5 })).rejects.toThrow('invalid connection limit');
  });
});

describe('projectHealth', () => {
  const disk = (used: number, total = 100) => ({ diskTotalBytes: total, diskUsedBytes: used });
  it.each<[string, number | null, number, ServerStatus | null, { diskTotalBytes: number | null; diskUsedBytes: number | null }, ProjectHealth]>([
    ['healthy', 10, 40, 'online', disk(50), 'healthy'],
    ['exactly 80 % of the limit is still healthy', 32, 40, 'online', disk(50), 'healthy'],
    ['above 80 % of the limit', 33, 40, 'online', disk(50), 'warning'],
    ['exactly 85 % disk is still healthy', 1, 40, 'online', disk(85), 'healthy'],
    ['above 85 % disk', 1, 40, 'online', disk(86), 'warning'],
    ['unknown disk is not a warning', 1, 40, 'online', { diskTotalBytes: null, diskUsedBytes: null }, 'healthy'],
    ['zero-size disk is not a warning', 1, 40, 'online', disk(0, 0), 'healthy'],
    ['offline server', 1, 40, 'offline', disk(10), 'unreachable'],
    ['disabled server', 1, 40, 'disabled', disk(10), 'unreachable'],
    ['unknown server', 1, 40, null, disk(10), 'unreachable'],
    ['no connection figure', null, 40, 'online', disk(10), 'unreachable'],
    ['offline beats warning', 39, 40, 'offline', disk(99), 'unreachable'],
  ])('%s', (_n, connections, limit, status, d, expected) => {
    expect(projectHealth(connections, limit, status, d, { lastAttemptFailed: false, noGoodBackupFor48h: false })).toBe(expected);
  });
});

describe('internet access (managed Postgres, pg_hba)', () => {
  let managed: ManagedPg;
  let w: World;
  const ssl = '?sslmode=require&uselibpqcompat=true';
  const ruleCount = async (db: string): Promise<number> =>
    Number((await w.pools.get(18).query('select count(*) from pg_hba_file_rules where database @> array[$1]', [db])).rows[0].count);

  /** pg_reload_conf only signals the postmaster; give it a moment. */
  const connectEventually = async (user: string, pw: string, db: string): Promise<pg.Client> => {
    let last: unknown;
    for (let i = 0; i < 20; i++) {
      try { return await connectAs(managed, user, pw, db, ssl); } catch (e) { last = e; await sleep(250); }
    }
    throw last;
  };

  beforeAll(async () => {
    managed = await startManagedPg(18);
    w = await buildWorld(
      { endpoint: managed.endpoint, user: 'basalt_admin', password: managed.adminPassword },
      { store: new ContainerHbaStore(managed), config: { netSubnet: managed.subnet, netGateway: managed.gateway } },
    );
  }, 240_000);

  afterAll(async () => {
    await w?.close();
    await managed?.stop();
  });

  it('turning internet on writes the rule and a TLS gateway connection succeeds', async () => {
    const { password } = await w.service.create(req('net-on'), ctx);
    await expect(connectAs(managed, 'net_on', password, 'net_on', ssl)).rejects.toMatchObject({ code: '28000' });
    const updated = await w.service.update('net-on', { internetAccess: true }, ctx);
    expect(updated.internetAccess).toBe(true);
    expect(await managed.readInternetRules()).toContain('hostssl "net_on" "net_on" all scram-sha-256');
    expect(await ruleCount('net_on')).toBe(1);
    const c = await connectEventually('net_on', password, 'net_on');
    await c.end();
    const { rows } = await w.meta.query("select action from audit_log where target = 'net-on' and action like 'project.%' order by id");
    expect(rows.map((r) => r.action)).toEqual(['project.created', 'project.internet_on']);
  });

  it('turning internet off ends sessions from outside the apps’ network', async () => {
    const { password } = await w.service.create(req('net-off', true), ctx);
    const old = await connectEventually('net_off', password, 'net_off');
    await old.query('select 1');
    const off = await w.service.update('net-off', { internetAccess: false, retentionDays: 21 }, ctx);
    expect(off).toMatchObject({ internetAccess: false, retentionDays: 21 });
    await expectTerminated(old);
    await expect(connectAs(managed, 'net_off', password, 'net_off', ssl)).rejects.toMatchObject({ code: '28000' });
    expect(await ruleCount('net_off')).toBe(0);
    const { rows } = await w.meta.query("select action, detail from audit_log where target = 'net-off' and action like 'project.%' order by id");
    expect(rows.map((r) => r.action)).toEqual(['project.created', 'project.internet_off', 'project.updated']);
    expect(rows[2].detail).toEqual({ fields: ['retentionDays'] });
  });

  it('a failed hba sync reverts the row and rethrows, without an internet audit row', async () => {
    await w.service.create(req('net-bad'), ctx);
    const broken = new ProjectService({
      repo: w.repo, settings: new SettingsRepo(w.meta), pools: w.pools, meta: w.meta, registry: w.registry,
      config: testConfig({ endpoint: managed.endpoint, user: 'basalt_admin', password: managed.adminPassword } as TestPg, { secretKey: KEY }),
      logger, hba: { sync: async () => { throw new Error('hba exploded'); } } as never,
    });
    await expect(broken.update('net-bad', { internetAccess: true, retentionDays: 9 }, ctx)).rejects.toThrow('hba exploded');
    expect(await w.repo.getReady('net-bad')).toMatchObject({ internetAccess: false, retentionDays: 9 });
    const { rows } = await w.meta.query("select action, detail from audit_log where target = 'net-bad' and action like 'project.%' order by id");
    expect(rows.map((r) => r.action)).toEqual(['project.created', 'project.updated']);
  });
  const failingMeta = { query: async () => { throw new Error('audit table gone'); } } as unknown as pg.Pool;
  const serviceWith = (over: Partial<ConstructorParameters<typeof ProjectService>[0]>) => new ProjectService({
    repo: w.repo, settings: new SettingsRepo(w.meta), pools: w.pools, meta: w.meta, registry: w.registry,
    config: w.config, logger, hba: new HbaManager({ store: new ContainerHbaStore(managed), pools: w.pools, listInternetProjects: (m) => w.repo.internetProjects(m), logger }),
    ...over,
  });

  it('an audit failure after turning internet off still ends outside sessions', async () => {
    const { password } = await w.service.create(req('net-audit', true), ctx);
    const old = await connectEventually('net_audit', password, 'net_audit');
    await old.query('select 1');
    await expect(serviceWith({ meta: failingMeta }).update('net-audit', { internetAccess: false }, ctx)).rejects.toThrow('audit table gone');
    expect((await w.repo.getReady('net-audit'))!.internetAccess).toBe(false);
    await expectTerminated(old);
  });

  it('{ internetAccess: false } on an already-off project ends a lingering outside session', async () => {
    const { password } = await w.service.create(req('net-retry', true), ctx);
    const lingering = await connectEventually('net_retry', password, 'net_retry');
    await lingering.query('select 1');
    // The state a missed cut-off leaves: row and hba say off (the rule file is untouched here), a session is still open.
    const project = (await w.repo.getReady('net-retry'))!;
    await w.repo.update(project.id, { internetAccess: false });
    await w.service.update('net-retry', { internetAccess: false }, ctx);
    await expectTerminated(lingering);
    expect((await w.meta.query("select 1 from audit_log where target = 'net-retry' and action like 'project.internet%'")).rowCount).toBe(0);
  });

  it('a second pass ends a session that got in after the first one, and close() cancels it', async () => {
    const { password } = await w.service.create(req('net-late', true), ctx);
    const noSync = { sync: async () => {} } as never;
    const svc = serviceWith({ hba: noSync, recheckDelayMs: () => 1500 });
    await svc.update('net-late', { internetAccess: false }, ctx);
    // The rule is still in the file (sync was a stub), so this session authenticates after the first pass.
    const late = await connectEventually('net_late', password, 'net_late');
    await late.query('select 1');
    await sleep(2500);
    await expectTerminated(late);

    const { password: p2 } = await w.service.create(req('net-closed', true), ctx);
    const cancelled = serviceWith({ hba: noSync, recheckDelayMs: () => 1000 });
    await cancelled.update('net-closed', { internetAccess: false }, ctx);
    await sleep(300); // let the timer be set
    cancelled.close();
    const survivor = await connectEventually('net_closed', p2, 'net_closed');
    await sleep(1800);
    await expect(survivor.query('select 1')).resolves.toBeDefined();
    await survivor.end();
  }, 30_000);

  it('the second pass skips a project that was turned on again', async () => {
    const { password } = await w.service.create(req('net-again', true), ctx);
    const noSync = { sync: async () => {} } as never;
    const svc = serviceWith({ hba: noSync, recheckDelayMs: () => 1200 });
    await svc.update('net-again', { internetAccess: false }, ctx);
    await svc.update('net-again', { internetAccess: true }, ctx);
    const c = await connectEventually('net_again', password, 'net_again');
    await sleep(2000);
    await expect(c.query('select 1')).resolves.toBeDefined();
    await c.end();
    svc.close();
  }, 30_000);
});
