import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ZodError } from 'zod';
import type { ProjectHealth, ServerStatus } from '@basalt/shared';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { HbaManager } from '../src/hba/manager.js';
import { pgAdmin } from '../src/projects/pg-admin.js';
import { ProjectRepo } from '../src/projects/repo.js';
import { ProjectService } from '../src/projects/service.js';
import { ProjectStats, projectHealth } from '../src/projects/stats.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { ServerRegistry } from '../src/servers/registry.js';
import { SettingsRepo } from '../src/settings/settings-repo.js';
import { testConfig } from './helpers/app.js';
import { ContainerHbaStore, startManagedPg, type ManagedPg } from './helpers/managed-pg.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const logger = { info: () => {}, warn: () => {}, error: () => {} };
const ctx = { ip: '203.0.113.9' };
const KEY = randomBytes(32);

const req = (name: string, internetAccess = false) => ({ name, majorVersion: 18, backupsEnabled: true, internetAccess });

interface World {
  meta: pg.Pool; pools: AdminPools; repo: ProjectRepo; registry: ServerRegistry; service: ProjectService;
  stats: ProjectStats; close(): Promise<void>;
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
  const stats = new ProjectStats({
    pools, registry, vps: { latest: () => ({ cpuPercent: null, memTotalBytes: null, memUsedBytes: null, diskTotalBytes: 100, diskUsedBytes: 10, sampledAt: '' }) },
  });
  return { meta, pools, repo, registry, service, stats, close: async () => { await pools.closeAll(); await meta.end(); } };
}

const rejection = async (p: Promise<unknown>): Promise<unknown> => {
  try { await p; } catch (e) { return e; }
  throw new Error('expected rejection');
};

async function connectAs(pgc: { endpoint: { host: string; port: number } }, user: string, password: string, db: string, query = ''): Promise<pg.Client> {
  const url = `postgresql://${user}:${encodeURIComponent(password)}@${pgc.endpoint.host}:${pgc.endpoint.port}/${db}${query}`;
  const c = new pg.Client({ connectionString: url, connectionTimeoutMillis: 10_000 });
  c.on('error', () => {});
  await c.connect();
  return c;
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
      expect(map.get(a.id)).toEqual({ sizeBytes: null, connections: null, health: 'unreachable' });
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
    });
    expect((await broken.summaries([a])).get(a.id)).toEqual({ sizeBytes: null, connections: null, health: 'unreachable' });
    expect(await broken.overview(a)).toMatchObject({ health: 'unreachable', tableCount: null, largestTables: [], slowestQuery: null });
  });

  it('pg-admin helpers refuse bad identifiers and verifiers', async () => {
    const pool = w.pools.get(18);
    await expect(pgAdmin.setRolePassword(pool, { role: 'x; drop', verifier: 'SCRAM-SHA-256$4096:a$b:c' })).rejects.toThrow('invalid identifier');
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
    expect(projectHealth(connections, limit, status, d)).toBe(expected);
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

  it('turning internet off ends sessions from outside basalt_net', async () => {
    const { password } = await w.service.create(req('net-off', true), ctx);
    const old = await connectEventually('net_off', password, 'net_off');
    await old.query('select 1');
    const off = await w.service.update('net-off', { internetAccess: false, retentionDays: 21 }, ctx);
    expect(off).toMatchObject({ internetAccess: false, retentionDays: 21 });
    await expect(old.query('select 1')).rejects.toMatchObject({ code: '57P01' });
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
});
