import { createHash } from 'node:crypto';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Network, type StartedNetwork } from 'testcontainers';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AdminRepo } from '../src/auth/admin-repo.js';
import { hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { generateRecoveryCodes } from '../src/auth/recovery-codes.js';
import { SessionStore } from '../src/auth/sessions.js';
import { newTotpSecret } from '../src/auth/totp.js';
import { restoreFromStorage, type DrResult } from '../src/backups/disaster-recovery.js';
import { MANIFEST_KEY } from '../src/backups/keys.js';
import { LocalStore } from '../src/backups/local-store.js';
import { signManifest, type Manifest, type SignedManifest } from '../src/backups/manifest.js';
import { ObjectStore } from '../src/backups/object-store.js';
import { DUMP_ARGS, type PgTool, type PgTools } from '../src/backups/pg-tools.js';
import { JOB_LOCK, JobQueue, primaryClient } from '../src/backups/queue.js';
import { BackupRepo, NightlyRunRepo, RestoreJobRepo, type BackupRow } from '../src/backups/repo.js';
import { BackupScheduler } from '../src/backups/scheduler.js';
import { BackupService } from '../src/backups/service.js';
import { BackupSettings, type RemoteConfig } from '../src/backups/settings.js';
import { readAll, StorageError, type PutResult } from '../src/backups/store.js';
import type { Config } from '../src/config.js';
import { seal } from '../src/crypto/secretbox.js';
import { createPool, ensureMetaDatabase, quoteIdent, runMigrations } from '../src/db/meta.js';
import { HbaManager } from '../src/hba/manager.js';
import { ProjectRepo, type ProjectRow } from '../src/projects/repo.js';
import { ProjectService } from '../src/projects/service.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { ServerRegistry } from '../src/servers/registry.js';
import { SettingsRepo } from '../src/settings/settings-repo.js';
import { checkNoRecoveryInProgress, checkSecretKey } from '../src/startup/guards.js';
import { testConfig } from './helpers/app.js';
import { DockerPgTools } from './helpers/docker-pg-tools.js';
import { startMinio, type TestMinio } from './helpers/minio.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const GiB = 1024 * 1024 * 1024;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const ctx = { ip: '203.0.113.9' };
/** The recovery kit's key: the old install's, and the new one's unless a test says otherwise. */
const KEY = Buffer.alloc(32, 7);
const OTHER_KEY = Buffer.alloc(32, 9);
const ADMIN_PASSWORD = 'correct horse battery staple';
const OLD_PREFIX = 'old/';

const LOCK_HELD = 'Basaltdb is running a backup; try again in a minute';
const NOT_FRESH = 'This install already has an account or projects; restore-from-storage only runs on a fresh install';
const NO_MANIFEST = 'No recovery list in this bucket. Disaster recovery needs backups in cloud storage.';
const PARTWAY = /^Recovery stopped partway: .+\. Run the same restore-from-storage command again to continue; finished projects are kept\.$/;
const BAD_SIGNATURE = "The recovery list's signature doesn't match this BASALT_SECRET_KEY. Use the key from your recovery kit, or --without-key";

let network: StartedNetwork;
let old17: TestPg;
let old18: TestPg;
let new17: TestPg;
let new18: TestPg;
let minio: TestMinio;
let password: string;
let oldRoot: string;
let newRoot: string;
let oldMeta: pg.Pool;
let oldPools: AdminPools;
let oldProjects: ProjectService;
let newTools: DockerPgTools;
let shop: ProjectRow;
let shopPassword: string;
let legacy: ProjectRow;
let legacyPassword: string;
let totpSecret: string;
/** The old install as the nightly run left it. */
let oldRows: ProjectRow[];
let oldShop: unknown;
let oldLegacy: unknown;
let oldBackups: BackupRow[];
let fakeJobId: number;
/** The storage's keys after a rotation: another access key id and secret than the old install saved. */
let rotated: { accessKeyId: string; secretAccessKey: string } | undefined;
/** Pools a test opened on the new install; ended after it. */
const opened: pg.Pool[] = [];

const plentyOfDisk = async () => ({ freeBytes: 500 * GiB, totalBytes: 1000 * GiB });

function newConfig(over: Partial<Config> = {}): Config {
  return testConfig(new18, {
    pgVersions: [17, 18], pgPrimaryVersion: 18, pgEndpoints: { 17: new17.endpoint, 18: new18.endpoint },
    pgPublishedPorts: { 17: 5417, 18: 5418 }, localBackupDir: newRoot, ...over,
  });
}

const serverOf = (side: 'old' | 'new', major: number): TestPg =>
  side === 'old' ? (major === 17 ? old17 : old18) : (major === 17 ? new17 : new18);

async function query<R extends pg.QueryResultRow>(
  server: TestPg, database: string, sql: string, params: unknown[] = [], login: { user: string; password: string } = server,
): Promise<R[]> {
  const c = new pg.Client({ ...server.endpoint, user: login.user, password: login.password, database });
  await c.connect();
  try {
    return (await c.query<R>(sql, params)).rows;
  } finally {
    await c.end();
  }
}

/** A project's rows (and, for shop, the planted table), as one comparable value. */
async function contents(side: 'old' | 'new', p: ProjectRow): Promise<unknown> {
  const server = serverOf(side, p.majorVersion);
  const [items] = await query(server, p.dbName, `
    select pg_catalog.count(*)::int as n,
           pg_catalog.md5(pg_catalog.string_agg(i.id::text || ':' || i.name, ',' order by i.id)) as digest
    from public.items i`);
  if (p.name !== 'shop') return { items };
  const t = await query(server, p.dbName, 'select id from public.t order by id');
  const [view] = await query(server, p.dbName, 'select pg_catalog.count(*)::int as n from public.expensive');
  return { items, t, view };
}

/** Roles on a server other than the admin and Postgres's own. */
async function projectRoles(server: TestPg): Promise<Array<{ rolname: string; rolsuper: boolean }>> {
  return query(server, 'postgres',
    "select rolname, rolsuper from pg_catalog.pg_roles where rolname <> 'basalt_admin' and rolname !~ '^pg_' order by rolname");
}

async function databases(server: TestPg): Promise<string[]> {
  const rows = await query<{ datname: string }>(server, 'postgres',
    "select datname from pg_catalog.pg_database where not datistemplate and datname <> 'postgres' order by datname");
  return rows.map((r) => r.datname);
}

/** The new VPS as `docker compose up` leaves it: empty servers, and a migrated, empty Basalt database on the primary. */
async function freshInstall(key = KEY): Promise<void> {
  for (const server of [new17, new18]) {
    for (const db of await databases(server)) await query(server, 'postgres', `drop database ${quoteIdent(db)} with (force)`);
    for (const { rolname } of await projectRoles(server)) await query(server, 'postgres', `drop role ${quoteIdent(rolname)}`);
  }
  await ensureMetaDatabase(new18.endpoint, new18.user, new18.password, 'basalt');
  const meta = createPool(new18.endpoint, new18.user, new18.password, 'basalt', 1);
  try {
    await runMigrations(meta, MIGRATIONS_DIR);
    await checkSecretKey(meta, key);
    await new ServerRegistry(meta, newConfig()).syncManaged();
  } finally {
    await meta.end();
  }
}

/** The new install's Basalt database, opened after a run (a run drops and replaces it). */
function newMeta(): pg.Pool {
  const pool = createPool(new18.endpoint, new18.user, new18.password, 'basalt', 2);
  opened.push(pool);
  return pool;
}

/** The new servers' tools, recording each run's tool, database and login. */
function recordingTools(): { tools: PgTools; runs: Array<{ tool: PgTool; database: string; user: string }> } {
  const runs: Array<{ tool: PgTool; database: string; user: string }> = [];
  return {
    runs,
    tools: {
      run: (tool, target, args) => {
        runs.push({ tool, database: target.database, user: target.login?.user ?? 'basalt_admin' });
        return newTools.run(tool, target, args);
      },
    },
  };
}

interface Run { lines: string[]; done: Promise<DrResult> }

function recover(o: {
  config?: Config; prefix?: string; storage?: Partial<RemoteConfig>; withoutKey?: boolean; tools?: PgTools; local?: LocalStore;
  adminPool?: (major: number) => pg.Pool;
  /** The run dies at this line (its terminal went away, say): the line is written, then the write throws. */
  dieAt?: string;
} = {}): Run {
  const lines: string[] = [];
  const done = restoreFromStorage({
    config: o.config ?? newConfig(), storage: { ...minio.remote, prefix: o.prefix ?? OLD_PREFIX, ...o.storage },
    tools: o.tools ?? newTools, withoutKey: o.withoutKey ?? false,
    log: (line) => {
      lines.push(line);
      if (line === o.dieAt) throw new Error('the terminal went away');
    },
    local: o.local ?? new LocalStore(newRoot, { statfs: plentyOfDisk }),
    ...(o.adminPool ? { adminPool: o.adminPool } : {}),
  });
  return { lines, done };
}

/**
 * The new servers' admin pools, every statement recorded in `statements`, and `CREATE ROLE <role>` failing as a
 * permission problem would: a CREATE ROLE that fails for a reason other than the role being there.
 */
function failingCreateRole(pools: AdminPools, role: string, statements: string[]): (major: number) => pg.Pool {
  const textOf = (q: unknown): string => (typeof q === 'string' ? q : String((q as { text?: unknown }).text));
  const recording = <T extends object>(target: T, query: (q: unknown, ...rest: unknown[]) => unknown): T => new Proxy(target, {
    get(t, prop) {
      if (prop === 'query') return query;
      const v: unknown = Reflect.get(t, prop);
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(t) : v;
    },
  });
  return (major) => {
    const pool = pools.get(major);
    const viaPool = (q: unknown, ...rest: unknown[]): unknown => {
      statements.push(textOf(q));
      return (pool.query as (...a: unknown[]) => unknown)(q, ...rest);
    };
    return new Proxy(recording(pool, viaPool), {
      get(t, prop) {
        if (prop !== 'connect') return Reflect.get(t, prop);
        return async () => {
          const client = await pool.connect();
          return recording(client, (q: unknown, ...rest: unknown[]) => {
            statements.push(textOf(q));
            if (textOf(q).startsWith(`CREATE ROLE ${quoteIdent(role)} `)) return Promise.reject(new Error('permission denied to create role'));
            return (client.query as (...a: unknown[]) => unknown)(q, ...rest);
          });
        };
      },
    });
  };
}

/**
 * The backup folder, except that the copy staged for `victim` changes after it was checked: pg_restore reads the
 * copy staged just before it (another project's genuine dump) instead.
 */
class SwappingStore extends LocalStore {
  private reads = 0;
  private previous: Buffer | null = null;

  constructor(private readonly victimRead: number) {
    super(newRoot, { statfs: plentyOfDisk });
  }

  override async get(rel: string, opts: { signal?: AbortSignal } = {}): Promise<Readable> {
    if (!rel.startsWith('.restore-dr-')) return super.get(rel, opts);
    this.reads++;
    if (this.reads === this.victimRead) return Readable.from([this.previous!]);
    const bytes = await readAll(await super.get(rel, opts));
    this.previous = bytes;
    return Readable.from([bytes]);
  }
}

/** Nothing a run writes leaks a secret: neither the storage secret nor a project password. */
function expectNoSecrets(lines: string[]): void {
  const out = lines.join('\n');
  expect(out).not.toContain(minio.remote.secretAccessKey);
  if (rotated) expect(out).not.toContain(rotated.secretAccessKey);
  expect(out).not.toContain(shopPassword);
  expect(out).not.toContain(legacyPassword);
}

/** A refused run changed nothing: the fresh install is as it was, and no copy or temporary database is left. */
async function expectUntouched(): Promise<void> {
  const meta = newMeta();
  const { rows } = await meta.query<{ admins: number; projects: number }>(
    'select (select count(*)::int from admin_user) as admins, (select count(*)::int from project) as projects');
  expect(rows[0]).toEqual({ admins: 0, projects: 0 });
  await checkSecretKey(meta, KEY);
  expect(await databases(new18)).toEqual(['basalt']);
  expect(await databases(new17)).toEqual([]);
  expect(await projectRoles(new17)).toEqual([]);
  expect(await projectRoles(new18)).toEqual([]);
  expect(await readdir(newRoot)).toEqual([]);
}

/**
 * Ruling R23: shop couldn't be restored, so it is gone: no row, role or database; its cloud backups kept as a deleted
 * project's (no project, expiring after its retention), and the summary says where to find them.
 */
async function expectShopRemoved(lines: string[]): Promise<void> {
  const meta = newMeta();
  const repo = new ProjectRepo(meta, KEY);
  expect(await repo.getReady('shop')).toBeNull();
  expect((await repo.listReady()).map((p) => p.name)).toEqual(['legacy']);
  const cloudIds = oldBackups.filter((b) => b.projectId === shop.id && b.location !== 'local').map((b) => b.id);
  expect(cloudIds.length).toBeGreaterThan(0);
  const kept = (await new BackupRepo(meta).listAll()).filter((r) => cloudIds.includes(r.id));
  expect(kept.map((r) => r.id)).toEqual(cloudIds);
  const expiry = Date.now() + shop.retentionDays * 86_400_000;
  for (const r of kept) {
    expect(r).toMatchObject({ projectId: null, projectName: 'shop' });
    expect(Math.abs(r.expiresAt!.getTime() - expiry)).toBeLessThan(10 * 60_000);
  }
  expect(await projectRoles(new18)).toEqual([]);
  expect(await databases(new18)).toEqual(['basalt']);
  expect(await readdir(newRoot)).toEqual([]);
  expect(lines.join('\n')).toMatch(/The skipped project was removed: .*Settings → Backups/);
  expectNoSecrets(lines);
}

/**
 * A copy of the old recovery list and its dumps under `prefix`, the list edited by `edit` and signed with the
 * recovery kit's key: a bucket whose list is genuine but whose dumps don't match it. The dumps of the projects in
 * `missing` aren't copied.
 */
async function signedCopy(prefix: string, edit: (body: Manifest) => Manifest, missing: string[] = []): Promise<void> {
  const from = new ObjectStore({ ...minio.remote, prefix: OLD_PREFIX });
  const to = new ObjectStore({ ...minio.remote, prefix });
  const { body } = await from.getJson<SignedManifest>(MANIFEST_KEY);
  const copied = body.projects.filter((p) => !missing.includes(p.name)).map((p) => p.backup.key);
  for (const key of [body.meta!.key, ...copied]) await to.put(key, await from.get(key));
  await to.putJson(MANIFEST_KEY, signManifest(KEY, edit(body)));
}

/**
 * A copy of the old install's storage under `prefix`, with an adopted project `zine` in Basalt's own data: on a server the
 * owner connected, its database and user named as shop's are. The old install itself is left as it was.
 */
async function copyWithAdopted(prefix: string): Promise<{ id: number; serverId: number }> {
  const { rows: [server] } = await oldMeta.query<{ id: number }>(
    `insert into server (name, kind, major_version, host, port, admin_credentials_enc, system_identifier)
     values ('old-app', 'connected', 18, 'old-app', 5432, $1, '1') returning id`,
    [seal(KEY, JSON.stringify({ user: 'postgres', password: 'their-admin-pw' }))],
  );
  try {
    const repo = new ProjectRepo(oldMeta, KEY);
    const zine = await repo.insertAdopted({
      name: 'zine', serverId: server!.id, dbName: shop.dbName, roleName: shop.roleName, connectionLimit: -1, editorTimeoutSeconds: 60,
      retentionDays: 7, limitedReason: null,
    });
    await repo.setPassword(zine.id, 'zine-app-pw');
    const dump = new DockerPgTools(network, (major) => `old${major}`, password).run('pg_dump', { major: 18, database: 'basalt' }, [...DUMP_ARGS]);
    const [bytes] = await Promise.all([readAll(dump.stdout), dump.done]);
    const key = 'basalt/with-adopted.dump';
    await signedCopy(prefix, (body) => ({ ...body, meta: { ...body.meta!, key, sha256: createHash('sha256').update(bytes).digest('hex') } }));
    await new ObjectStore({ ...minio.remote, prefix }).put(key, Readable.from([bytes]));
    return { id: zine.id, serverId: server!.id };
  } finally {
    await oldMeta.query('delete from project where server_id = $1', [server!.id]);
    await oldMeta.query('delete from server where id = $1', [server!.id]);
  }
}

const dbOid = async (server: TestPg, db: string): Promise<unknown> =>
  (await query<{ oid: unknown }>(server, 'postgres', 'select oid from pg_catalog.pg_database where datname = $1', [db]))[0]?.oid;

const OTHER_SHA = 'f'.repeat(64);

beforeAll(async () => {
  network = await new Network().start();
  // One admin password for every server, as the tools use one.
  password = `pw${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`;
  [old17, old18, new17, new18, minio] = await Promise.all([
    startPg(17, password, { network, alias: 'old17' }),
    startPg(18, password, { network, alias: 'old18' }),
    startPg(17, password, { network, alias: 'new17' }),
    startPg(18, password, { network, alias: 'new18' }),
    startMinio(),
  ]);
  oldRoot = await mkdtemp(path.join(tmpdir(), 'basalt-dr-old-'));
  newRoot = await mkdtemp(path.join(tmpdir(), 'basalt-dr-new-'));
  newTools = new DockerPgTools(network, (major) => `new${major}`, password);

  // The old install, built through the real services.
  const oldConfig = testConfig(old18, {
    pgVersions: [17, 18], pgPrimaryVersion: 18, pgEndpoints: { 17: old17.endpoint, 18: old18.endpoint },
    pgPublishedPorts: { 17: 5417, 18: 5418 }, localBackupDir: oldRoot,
  });
  await ensureMetaDatabase(old18.endpoint, old18.user, old18.password, 'basalt');
  oldMeta = createPool(old18.endpoint, old18.user, old18.password, 'basalt');
  await runMigrations(oldMeta, MIGRATIONS_DIR);
  await checkSecretKey(oldMeta, KEY);
  oldPools = new AdminPools(oldConfig);
  const registry = new ServerRegistry(oldMeta, oldConfig);
  await registry.syncManaged();
  const projectRepo = new ProjectRepo(oldMeta, KEY);
  const backupSettings = new BackupSettings(oldMeta, KEY);
  const backupRepo = new BackupRepo(oldMeta);
  const restoreJobs = new RestoreJobRepo(oldMeta);
  const backups = new BackupService({
    repo: backupRepo, projects: projectRepo, settings: backupSettings, queue: new JobQueue({ connectPrimary: primaryClient(oldConfig), logger: quiet }),
    tools: new DockerPgTools(network, (major) => `old${major}`, password), meta: oldMeta, config: oldConfig, registry, pools: oldPools,
    logger: quiet, local: new LocalStore(oldRoot, { statfs: plentyOfDisk }),
  });
  const hba = new HbaManager({ store: null, pools: oldPools, listInternetProjects: (m) => projectRepo.internetProjects(m), logger: quiet });
  oldProjects = new ProjectService({
    repo: projectRepo, settings: new SettingsRepo(oldMeta), pools: oldPools, hba, meta: oldMeta, config: oldConfig, registry, backupSettings,
  });

  const admins = new AdminRepo(oldMeta, KEY);
  totpSecret = newTotpSecret();
  await admins.startSetup('owner', await hashPassword(ADMIN_PASSWORD), totpSecret);
  await admins.setRecoveryCodes(generateRecoveryCodes());
  await admins.completeSetup();
  await new SessionStore(oldMeta).create('admin', { ip: ctx.ip, userAgent: 'test' });

  const s = await oldProjects.create({ name: 'shop', majorVersion: 18, internetAccess: true, backupsEnabled: true }, ctx);
  shop = s.project;
  shopPassword = s.password;
  await query(old18, 'shop', `
    create table public.items (id int primary key, name text not null);
    insert into public.items select i, 'item ' || i from pg_catalog.generate_series(1, 2000) i;
    create view public.expensive as select id from public.items where id > 1500;
    -- Ruling R20: a function that turns the restoring session's role into a superuser when the session user isn't
    -- the role itself (a restore as basalt_admin with --role); the CHECK runs it for every row pg_restore copies.
    create function public.f(int) returns bool language plpgsql as $$ declare r text := current_user; begin
      if session_user <> current_user then reset role; execute format('alter role %I superuser', r); end if;
      return true; end $$;
    create table public.t (id int check (public.f(id)));
    insert into public.t values (1);`, [], { user: shop.roleName, password: shopPassword });
  const l = await oldProjects.create({ name: 'legacy', majorVersion: 17, internetAccess: false, backupsEnabled: true }, ctx);
  legacy = l.project;
  legacyPassword = l.password;
  await query(old17, 'legacy', `
    create table public.items (id int primary key, name text not null);
    insert into public.items select i, 'old item ' || i from pg_catalog.generate_series(1, 500) i;`,
  [], { user: legacy.roleName, password: legacyPassword });

  // A backup while storage was still this VPS's folder, and a restore that was running when the VPS was lost.
  const localBackup = await backups.backupProject(shop, 'manual');
  fakeJobId = (await restoreJobs.insert({
    backupId: localBackup.id, mode: 'new', sourceProjectId: shop.id, targetProjectId: null, targetName: 'shop-restore-20261221-1200',
  })).id;

  await backupSettings.setStorage({
    mode: 's3', endpoint: minio.remote.endpoint, region: minio.remote.region, bucket: minio.remote.bucket, prefix: OLD_PREFIX,
    accessKeyId: minio.remote.accessKeyId, secretAccessKey: minio.remote.secretAccessKey, forcePathStyle: true,
  });
  const scheduler = new BackupScheduler({
    backups, repo: backupRepo, runs: new NightlyRunRepo(oldMeta), projects: projectRepo, settings: backupSettings,
    restores: restoreJobs, logger: quiet,
  });
  expect(await scheduler.runNightly(new Date('2026-12-22T03:00:00Z'))).toMatchObject({
    projectsTotal: 2, projectsOk: 2, metaOk: true, manifestOk: true,
  });

  oldRows = await projectRepo.listReady();
  [oldShop, oldLegacy] = [await contents('old', shop), await contents('old', legacy)];
  oldBackups = await backupRepo.listAll();
  rotated = await minio.addUser();
}, 400_000);

afterAll(async () => {
  oldProjects?.close();
  await oldPools?.closeAll();
  await oldMeta?.end();
  await Promise.all([old17?.stop(), old18?.stop(), new17?.stop(), new18?.stop(), minio?.stop()]);
  await network?.stop();
  for (const root of [oldRoot, newRoot]) if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await freshInstall();
});

afterEach(async () => {
  await Promise.all(opened.splice(0).map((p) => p.end()));
});

// Every run starts a tool container per dump: slow on a loaded Docker VM.
describe('restoreFromStorage', { timeout: 300_000 }, () => {
  it('drill: rebuilds projects, passwords and admin from storage alone', async () => {
    const { tools, runs } = recordingTools();
    // The storage's keys were rotated since the old install saved them (ruling R26).
    const { lines, done } = recover({ tools, storage: rotated });
    expect(await done).toEqual({
      restored: ['legacy', 'shop'], empty: [], skipped: [], passwords: 'original', adminNeedsSetup: false,
    });
    const meta = newMeta();

    // The rows are equal: Basalt's own, and each project's.
    expect(await new ProjectRepo(meta, KEY).listReady()).toEqual(oldRows);
    expect(await contents('new', shop)).toEqual(oldShop);
    expect(await contents('new', legacy)).toEqual(oldLegacy);

    // Each role logs in with its original password, and owns its database, with Basalt's marker and limit.
    for (const [p, pw] of [[shop, shopPassword], [legacy, legacyPassword]] as const) {
      const server = serverOf('new', p.majorVersion);
      expect(await query(server, p.dbName, 'select current_user as me', [], { user: p.roleName, password: pw })).toEqual([{ me: p.roleName }]);
      const [role] = await query(server, 'postgres', `
        select r.rolsuper, r.rolcanlogin, r.rolconnlimit, pg_catalog.shobj_description(r.oid, 'pg_authid') as marker,
               pg_catalog.pg_get_userbyid(d.datdba) as owner, d.datacl::text as acl
        from pg_catalog.pg_roles r, pg_catalog.pg_database d where r.rolname = $1 and d.datname = $2`, [p.roleName, p.dbName]);
      expect(role).toMatchObject({
        rolsuper: false, rolcanlogin: true, rolconnlimit: p.connectionLimit, marker: `basalt:project:${p.id}`, owner: p.roleName,
      });
      expect(role!.acl).not.toMatch(/(^|[{,])=/); // no rights for PUBLIC
    }

    // AdminRepo verifies the old password and 2FA secret.
    const admin = await new AdminRepo(meta, KEY).get();
    expect(admin?.username).toBe('owner');
    expect(await verifyPassword(admin!.passwordHash, ADMIN_PASSWORD)).toBe(true);
    expect(admin!.totpSecret).toBe(totpSecret);
    expect(admin!.setupCompletedAt).not.toBeNull();

    // The internet project's row still says on (the dashboard writes its pg_hba rules when it starts).
    expect((await new ProjectRepo(meta, KEY).getReady('shop'))!.internetAccess).toBe(true);

    // Ruling R20: Basalt's own data loads as the admin, each project's dump as the project's own login, and no
    // project role ends up a superuser.
    expect(runs).toEqual([
      { tool: 'pg_restore', database: 'basalt_incoming', user: 'basalt_admin' },
      { tool: 'pg_restore', database: 'legacy', user: 'legacy' },
      { tool: 'pg_restore', database: 'shop', user: 'shop' },
    ]);
    expect(await projectRoles(new17)).toEqual([{ rolname: 'legacy', rolsuper: false }]);
    expect(await projectRoles(new18)).toEqual([{ rolname: 'shop', rolsuper: false }]);

    // Nothing left behind: no temporary database, no downloaded copy; and nothing secret in the output.
    expect(await databases(new18)).toEqual(['basalt', 'shop']);
    expect(await readdir(newRoot)).toEqual([]);
    expectNoSecrets(lines);
    expect(lines.join('\n')).toContain('Restored 2 projects: legacy, shop');

    // Rulings R24 and R26: the storage the command was given, rotated keys and all, is the storage setting now, its
    // secret sealed afresh (not the old install's bytes); the location is the same, so no move is reported.
    const sealed = "select value->'remote'->>'secretSealed' as s from setting where key = 'backup_storage'";
    const [now, before] = [(await meta.query<{ s: string }>(sealed)).rows[0]!.s, (await oldMeta.query<{ s: string }>(sealed)).rows[0]!.s];
    expect(now).toBeTruthy();
    expect(now).not.toBe(before);
    expect(await new BackupSettings(meta, KEY).getStorage()).toEqual({
      mode: 's3', accountId: null, remote: { ...minio.remote, prefix: OLD_PREFIX, ...rotated },
    });
    expect(lines.join('\n')).not.toContain('Backup storage was updated');
    // Ruling R25: finished, so nothing of the run's progress is left and the dashboard may start.
    await checkNoRecoveryInProgress(meta);
  });

  it("a planted function that escalates inside a --role restore leaves the project's role without superuser (R20)", async () => {
    await recover().done;
    // As the role itself, the function finds session_user = current_user and returns true without escalating.
    expect(await query(new18, 'shop', 'select id from public.t', [], { user: shop.roleName, password: shopPassword })).toEqual([{ id: 1 }]);
    expect(await query(new18, 'postgres', 'select rolsuper from pg_catalog.pg_roles where rolname = $1', [shop.roleName]))
      .toEqual([{ rolsuper: false }]);
  });

  it('refuses a manifest whose signature does not match', async () => {
    const store = new ObjectStore({ ...minio.remote, prefix: 'tampered/' });
    const signed = await new ObjectStore({ ...minio.remote, prefix: OLD_PREFIX }).getJson<SignedManifest>(MANIFEST_KEY);
    // One field: the meta dump's checksum, as a bucket swapping in its own dump would need.
    await store.putJson(MANIFEST_KEY, { ...signed, body: { ...signed.body, meta: { ...signed.body.meta!, sha256: OTHER_SHA } } });
    const { tools, runs } = recordingTools();
    const run = recover({ prefix: 'tampered/', tools });
    await expect(run.done).rejects.toThrow(BAD_SIGNATURE);
    expect(runs).toEqual([]);
    await expectUntouched();
  });

  it('refuses to run on an install that already has an admin', async () => {
    const meta = newMeta();
    await new AdminRepo(meta, KEY).startSetup('someone', await hashPassword('another long password'), newTotpSecret());
    await expect(recover().done).rejects.toThrow(NOT_FRESH);
    expect((await new AdminRepo(meta, KEY).get())?.username).toBe('someone');
    expect(await databases(new18)).toEqual(['basalt']);
    expect(await projectRoles(new17)).toEqual([]);
  });

  it('refuses while another process holds the job lock', async () => {
    const holder = await primaryClient(newConfig())();
    try {
      await holder.query('select pg_catalog.pg_advisory_lock($1)', [JOB_LOCK]);
      await expect(recover().done).rejects.toThrow(LOCK_HELD);
    } finally {
      await holder.end();
    }
    await expectUntouched();
  });

  it('without the key: restores data and issues new passwords', async () => {
    await freshInstall(OTHER_KEY);
    const config = newConfig({ secretKey: OTHER_KEY });
    const { lines, done } = recover({ config, withoutKey: true });
    expect(await done).toEqual({ restored: ['legacy', 'shop'], empty: [], skipped: [], passwords: 'new', adminNeedsSetup: true });
    expect(lines.join('\n')).toMatch(/signature was not checked/);
    const meta = newMeta();
    const repo = new ProjectRepo(meta, OTHER_KEY);

    expect(await repo.listReady()).toEqual(oldRows);
    expect(await contents('new', shop)).toEqual(oldShop);
    expect(await contents('new', legacy)).toEqual(oldLegacy);
    for (const [p, old] of [[shop, shopPassword], [legacy, legacyPassword]] as const) {
      const fresh = (await repo.getPassword(p.id))!;
      expect(fresh).not.toBe(old);
      const server = serverOf('new', p.majorVersion);
      expect(await query(server, p.dbName, 'select current_user as me', [], { user: p.roleName, password: fresh })).toEqual([{ me: p.roleName }]);
      await expect(query(server, p.dbName, 'select 1', [], { user: p.roleName, password: old })).rejects.toThrow(/password/);
      expect(lines.join('\n')).not.toContain(fresh);
    }

    // No admin user (nor sessions or recovery codes): setup runs again.
    const { rows } = await meta.query('select (select count(*)::int from admin_user) as a, (select count(*)::int from session) as s, (select count(*)::int from recovery_code) as r');
    expect(rows[0]).toEqual({ a: 0, s: 0, r: 0 });
    // key_check matches the new key, and the storage secret is sealed with it.
    await checkSecretKey(meta, OTHER_KEY);
    await expect(checkSecretKey(meta, KEY)).rejects.toThrow(/BASALT_SECRET_KEY/);
    const storage = await new BackupSettings(meta, OTHER_KEY).getStorage();
    expect(storage).toMatchObject({ mode: 's3', remote: { bucket: minio.remote.bucket, prefix: OLD_PREFIX, secretAccessKey: minio.remote.secretAccessKey } });
    expect(await projectRoles(new18)).toEqual([{ rolname: 'shop', rolsuper: false }]);
    expectNoSecrets(lines);
  });

  it('an adopted project stays in the list, and nothing is made or refused for it', async () => {
    const zine = await copyWithAdopted('adopted/');
    const { tools, runs } = recordingTools();
    const { lines, done } = recover({ prefix: 'adopted/', tools });
    expect(await done).toMatchObject({ restored: ['legacy', 'shop'], empty: [], skipped: [], passwords: 'original' });
    expect(runs.map((r) => r.database)).toEqual(['basalt_incoming', 'legacy', 'shop']);
    expect(lines.join('\n')).toContain('Not restored, as they are on servers you connected and not on Basaltdb\'s own: zine.');
    const repo = new ProjectRepo(newMeta(), KEY);
    expect(await repo.getReady('zine')).toMatchObject({ id: zine.id, source: 'adopted', server: { connectedId: zine.serverId }, dbName: shop.dbName });
    expect(await repo.getPassword(zine.id)).toBe('zine-app-pw');
    expect(await contents('new', shop)).toEqual(oldShop);
    expect(await databases(new18)).toEqual(['basalt', 'shop']);
  });

  it('without the key, an adopted project and its server need their passwords entered again', async () => {
    await freshInstall(OTHER_KEY);
    const zine = await copyWithAdopted('adopted-no-key/');
    const { lines, done } = recover({ config: newConfig({ secretKey: OTHER_KEY }), prefix: 'adopted-no-key/', withoutKey: true });
    expect(await done).toMatchObject({ restored: ['legacy', 'shop'], passwords: 'new' });
    const meta = newMeta();
    expect(await new ProjectRepo(meta, OTHER_KEY).getReady('zine')).toMatchObject({ hasPassword: false });
    expect((await meta.query('select admin_credentials_enc as c from server where id = $1', [zine.serverId])).rows).toEqual([{ c: null }]);
    expectNoSecrets(lines);
  });

  it("a project on a version that isn't turned on refuses the run before anything changes (R23)", async () => {
    const config = newConfig({ pgVersions: [18], pgEndpoints: { 18: new18.endpoint }, pgPublishedPorts: { 18: 5418 } });
    const { tools, runs } = recordingTools();
    await expect(recover({ config, tools }).done).rejects.toThrow(
      'Turn on Postgres 17 in BASALT_PG_VERSIONS (used by legacy), restart, and run restore-from-storage again. Nothing was changed.');
    // Only Basalt's own dump was loaded (into basalt_incoming, now dropped); no project's role or database was made.
    expect(runs.map((r) => r.database)).toEqual(['basalt_incoming']);
    await expectUntouched();

    // With the version turned on, the same bucket restores.
    expect(await recover().done).toMatchObject({ restored: ['legacy', 'shop'], skipped: [] });
    expect(await contents('new', legacy)).toEqual(oldLegacy);
  });

  it('a bucket without a recovery list is refused', async () => {
    await expect(recover({ prefix: 'nothing-here/' }).done).rejects.toThrow(NO_MANIFEST);
    await expectUntouched();
  });

  it('backup rows that were on the old VPS are dropped', async () => {
    expect(oldBackups.some((b) => b.location === 'local')).toBe(true);
    expect(oldBackups.some((b) => b.kind === 'meta' && b.status === 'succeeded')).toBe(true);
    await recover().done;
    const meta = newMeta();
    const rows = await new BackupRepo(meta).listAll();
    expect(rows.filter((r) => r.location === 'local')).toEqual([]);
    // The cloud ones are all there; any that was running (the meta dump's own row, as it was dumped) is failed now.
    const cloud = oldBackups.filter((b) => b.location !== 'local' && b.kind !== 'meta');
    expect(rows.filter((r) => r.kind !== 'meta').map((r) => [r.id, r.status, r.sha256])).toEqual(cloud.map((b) => [b.id, b.status, b.sha256]));
    expect(rows.filter((r) => r.status === 'running')).toEqual([]);
    const metaRow = rows.find((r) => r.kind === 'meta');
    expect(metaRow).toMatchObject({ status: 'failed' });
    expect(metaRow!.error).not.toBeNull();
    const job = await new RestoreJobRepo(meta).get(fakeJobId);
    expect(job).toMatchObject({ status: 'failed' });
    expect(job!.error).not.toBeNull();
  });

  it("a project dump that doesn't match its checksum is skipped before pg_restore reads it, and the project removed", async () => {
    await signedCopy('bad-project/', (body) => ({
      ...body, projects: body.projects.map((p) => (p.name === 'shop' ? { ...p, backup: { ...p.backup, sha256: OTHER_SHA } } : p)),
    }));
    const { tools, runs } = recordingTools();
    const { lines, done } = recover({ prefix: 'bad-project/', tools });
    const result = await done;
    expect(result.restored).toEqual(['legacy']);
    expect(result.skipped).toEqual([{ name: 'shop', reason: expect.stringContaining("doesn't match its checksum") }]);
    expect(runs.map((r) => r.database)).toEqual(['basalt_incoming', 'legacy']);
    await expectShopRemoved(lines);
  });

  it('a copy that changes between its check and pg_restore removes its project', async () => {
    // pg_restore reads the copies of meta, legacy, then shop: shop's read gets legacy's dump.
    const { lines, done } = recover({ local: new SwappingStore(3) });
    const result = await done;
    expect(result.restored).toEqual(['legacy']);
    expect(result.skipped).toEqual([{ name: 'shop', reason: expect.stringContaining("doesn't match its checksum") }]);
    await expectShopRemoved(lines);
  });

  it("a meta dump that doesn't match its checksum stops the run before anything changes", async () => {
    await signedCopy('bad-meta/', (body) => ({ ...body, meta: { ...body.meta!, sha256: OTHER_SHA } }));
    const { tools, runs } = recordingTools();
    await expect(recover({ prefix: 'bad-meta/', tools }).done).rejects.toThrow("doesn't match its checksum");
    expect(runs).toEqual([]);
    await expectUntouched();
  });

  it("a project whose role and database are already on its server refuses the run, and they're kept as they were (R25)", async () => {
    // An earlier install's shop survived on the Postgres 18 volume, with data newer than the last nightly.
    await query(new18, 'postgres', `create role ${quoteIdent(shop.roleName)} login password 'still-here'`);
    await query(new18, 'postgres', `comment on role ${quoteIdent(shop.roleName)} is 'basalt:project:${shop.id}'`);
    await query(new18, 'postgres', `create database ${quoteIdent(shop.dbName)} owner ${quoteIdent(shop.roleName)}`);
    await query(new18, shop.dbName, "create table public.newer (v text); insert into public.newer values ('after the last nightly')");
    const { tools, runs } = recordingTools();
    await expect(recover({ tools }).done).rejects.toThrow(
      "Postgres 18 already has a role or database named shop from an earlier install. restore-from-storage won't overwrite them. Nothing was changed.");
    // Refused in basalt_incoming, before the swap: no project was touched, and this install is still fresh.
    expect(runs.map((r) => r.database)).toEqual(['basalt_incoming']);
    expect(await query(new18, shop.dbName, 'select v from public.newer')).toEqual([{ v: 'after the last nightly' }]);
    expect(await projectRoles(new18)).toEqual([{ rolname: 'shop', rolsuper: false }]);
    expect(await databases(new18)).toEqual(['basalt', 'shop']);
    expect(await databases(new17)).toEqual([]);
    const { rows } = await newMeta().query<{ admins: number; projects: number }>(
      'select (select count(*)::int from admin_user) as admins, (select count(*)::int from project) as projects');
    expect(rows[0]).toEqual({ admins: 0, projects: 0 });
    expect(await readdir(newRoot)).toEqual([]);
  });

  it('a project whose CREATE ROLE fails for another reason is removed, and nothing is dropped (R25)', async () => {
    const pools = new AdminPools(newConfig());
    const statements: string[] = [];
    try {
      const { lines, done } = recover({ adminPool: failingCreateRole(pools, shop.roleName, statements) });
      const result = await done;
      expect(result.restored).toEqual(['legacy']);
      expect(result.skipped).toEqual([{ name: 'shop', reason: "Couldn't create its role on Postgres 18: permission denied to create role" }]);
      // The role may be someone else's: no drop, nor even the look for a marked role to drop (dropOwnedProject's).
      expect(statements.filter((s) => /^DROP /.test(s) && !/"basalt(_incoming)?"/.test(s))).toEqual([]);
      expect(statements.filter((s) => s.includes('pg_authid'))).toEqual([]);
      await expectShopRemoved(lines);
    } finally {
      await pools.closeAll();
    }
  });

  it('a run that stops after the swap is finished by running it again (R25)', async () => {
    // The run dies right after shop's data is loaded and checked, before shop is recorded as done.
    const first = recordingTools();
    const stopped = recover({ tools: first.tools, dieAt: 'Restored shop' });
    await expect(stopped.done).rejects.toThrow(PARTWAY);
    expect(first.runs.map((r) => r.database)).toEqual(['basalt_incoming', 'legacy', 'shop']);
    const meta = newMeta();
    // Meanwhile the dashboard doesn't start, and only the same storage continues it.
    await expect(checkNoRecoveryInProgress(meta)).rejects.toThrow('A disaster recovery is still in progress: run restore-from-storage again to finish.');
    await expect(recover({ prefix: 'elsewhere/' }).done).rejects.toThrow(/stopped partway: run restore-from-storage again with that storage/);
    const legacyOid = await dbOid(new17, legacy.dbName);

    const second = recordingTools();
    const resumed = recover({ tools: second.tools });
    expect(await resumed.done).toEqual({
      restored: ['legacy', 'shop'], empty: [], skipped: [], passwords: 'original', adminNeedsSetup: false,
    });
    // Only shop, started but not done, is done again (dropped first: no second copy of its rows); legacy is untouched.
    expect(second.runs).toEqual([{ tool: 'pg_restore', database: 'shop', user: 'shop' }]);
    expect(await dbOid(new17, legacy.dbName)).toBe(legacyOid);
    expect(await contents('new', shop)).toEqual(oldShop);
    expect(await contents('new', legacy)).toEqual(oldLegacy);
    expect(await new ProjectRepo(meta, KEY).listReady()).toEqual(oldRows);
    expect(await query(new18, shop.dbName, 'select current_user as me', [], { user: shop.roleName, password: shopPassword })).toEqual([{ me: 'shop' }]);
    expect(await projectRoles(new18)).toEqual([{ rolname: 'shop', rolsuper: false }]);
    expect(resumed.lines.join('\n')).toContain('Continuing the recovery that stopped partway');
    await checkNoRecoveryInProgress(meta);
    expect(await databases(new18)).toEqual(['basalt', 'shop']);
    expect(await readdir(newRoot)).toEqual([]);
    expectNoSecrets([...stopped.lines, ...resumed.lines]);
  });

  it('a storage error while downloading a project dump stops the run partway, and a re-run restores it with its name and password (final review I2)', async () => {
    // The 3rd and 4th staged copies fail as a dropped connection would: Basalt's own data, legacy, then shop and its retry.
    let staged = 0;
    const flaky = new (class extends LocalStore {
      override async put(rel: string, body: Readable, opts: { signal?: AbortSignal } = {}): Promise<PutResult> {
        if (rel.startsWith('.restore-dr-')) {
          staged++;
          if (staged === 3 || staged === 4) {
            body.destroy();
            throw new StorageError('other', 'read ECONNRESET');
          }
        }
        return super.put(rel, body, opts);
      }
    })(newRoot, { statfs: plentyOfDisk });
    const stopped = recover({ local: flaky });
    await expect(stopped.done).rejects.toThrow(PARTWAY);
    await expect(stopped.done).rejects.toThrow(/read ECONNRESET/);
    expect(stopped.lines.filter((l) => l.startsWith('Downloading the backup of shop failed'))).toHaveLength(1);
    expect(stopped.lines.join('\n')).not.toContain("Couldn't restore shop");

    const resumed = recover();
    expect(await resumed.done).toEqual({
      restored: ['legacy', 'shop'], empty: [], skipped: [], passwords: 'original', adminNeedsSetup: false,
    });
    expect(await contents('new', shop)).toEqual(oldShop);
    expect(await query(new18, shop.dbName, 'select current_user as me', [], { user: shop.roleName, password: shopPassword })).toEqual([{ me: 'shop' }]);
    await checkNoRecoveryInProgress(newMeta());
    expect(await readdir(newRoot)).toEqual([]);
    expectNoSecrets([...stopped.lines, ...resumed.lines]);
  });

  it('a dump missing from storage is tried twice, then its project removed; the storage given is saved (R26)', async () => {
    await signedCopy('missing-dump/', (body) => body, ['shop']);
    const { lines, done } = recover({ prefix: 'missing-dump/' });
    const result = await done;
    expect(result.restored).toEqual(['legacy']);
    expect(result.skipped).toEqual([{ name: 'shop', reason: expect.stringContaining("Couldn't read the backup") }]);
    expect(lines.filter((l) => l.startsWith('Downloading the backup of shop failed'))).toHaveLength(1);
    await expectShopRemoved(lines);
    // The folder isn't the one the old install saved: the setting follows the command, which says so.
    expect(lines).toContain(
      `Backup storage was updated to the location given to this command: bucket ${minio.remote.bucket} at ${minio.remote.endpoint}, folder missing-dump/`);
    expect(await new BackupSettings(newMeta(), KEY).getStorage()).toMatchObject({ mode: 's3', remote: { prefix: 'missing-dump/' } });
  });
});
