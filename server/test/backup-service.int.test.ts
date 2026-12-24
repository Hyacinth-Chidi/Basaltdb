import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, stat, writeFile, mkdir } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Network, type StartedNetwork } from 'testcontainers';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { MANIFEST_KEY } from '../src/backups/keys.js';
import { LocalStore, type DiskSpace } from '../src/backups/local-store.js';
import { verifyManifest, type SignedManifest } from '../src/backups/manifest.js';
import { ObjectStore } from '../src/backups/object-store.js';
import { StoppablePgTools, ToolError, type PgTools, type ToolRun } from '../src/backups/pg-tools.js';
import { JOB_LOCK, JobQueue, primaryClient } from '../src/backups/queue.js';
import { BackupRepo, type BackupRow } from '../src/backups/repo.js';
import { BackupBusy, BackupFailed, BackupService, type BackupServiceOptions } from '../src/backups/service.js';
import { BackupSettings } from '../src/backups/settings.js';
import { readAll } from '../src/backups/store.js';
import type { Config } from '../src/config.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { HbaManager, type HbaLogger } from '../src/hba/manager.js';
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
const ctx = { ip: '203.0.113.9' };
const KEY_STAMP = String.raw`\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z`;

let network: StartedNetwork;
let pg18: TestPg;
let minio: TestMinio;
let meta: pg.Pool;
let config: Config;
let pools: AdminPools;
let registry: ServerRegistry;
let repo: BackupRepo;
let projectRepo: ProjectRepo;
let settings: BackupSettings;
let tools: DockerPgTools;
let queue: JobQueue;
let root: string;
let local: LocalStore;
let backups: BackupService;
let shop: ProjectRow;
let blog: ProjectRow;
let legacy: ProjectRow;

/** A port nothing listens on: Postgres 17 is configured but not running. */
async function closedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

const sha256 = (b: Buffer): string => createHash('sha256').update(b).digest('hex');
const pad = (n: number): string => String(n).padStart(2, '0');
const localStamp = (d: Date): string =>
  `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;

/** Every file under `dir`, as paths relative to it with forward slashes. */
async function filesIn(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true });
  return entries
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
}

async function exists(p: string): Promise<boolean> {
  return stat(p).then(() => true, () => false);
}

async function settle(id: number): Promise<BackupRow> {
  for (let i = 0; i < 600; i++) {
    const row = (await repo.get(id))!;
    if (row.status !== 'running') return row;
    await sleep(100);
  }
  throw new Error(`backup ${id} still running`);
}

async function rowCount(): Promise<number> {
  return Number((await meta.query<{ n: string }>('select count(*) as n from backup')).rows[0]!.n);
}

async function audits(action: string): Promise<Array<{ target: string | null; ip: string | null; detail: unknown }>> {
  return (await meta.query('select target, ip, detail from audit_log where action = $1 order by id', [action])).rows;
}

function service(over: Partial<BackupServiceOptions> = {}): BackupService {
  return new BackupService({
    repo, projects: projectRepo, settings, tools, queue, meta, config, registry, pools, logger: quiet, local, ...over,
  });
}

/** A logger that keeps the warnings it is given. */
function capturingLogger(): { logger: HbaLogger; warnings: string[] } {
  const warnings: string[] = [];
  return { warnings, logger: { info: () => {}, warn: (m) => warnings.push(m), error: (m) => warnings.push(m) } };
}

/** The real tools, counting how often a tool was started. */
function countingTools(): { tools: PgTools; runs: () => number } {
  let n = 0;
  return { tools: { run: (tool, target, args) => { n++; return tools.run(tool, target, args); } }, runs: () => n };
}

/**
 * A pg_dump stand-in: it writes `written`, then either fails like a dump that broke part-way (`fail`), or keeps
 * running until it is killed (`hang`). `killed()` says whether kill() was called.
 */
function fakeDump(written: Buffer, how: 'fail' | 'hang'): { tools: PgTools; killed: () => boolean } {
  let killed = false;
  return {
    killed: () => killed,
    tools: {
      run: (): ToolRun => {
        const stdout = new PassThrough();
        let reject!: (e: Error) => void;
        const done = new Promise<void>((_resolve, r) => { reject = r; });
        done.catch(() => {});
        stdout.write(written);
        if (how === 'fail') {
          stdout.end();
          stdout.once('end', () => setTimeout(() => reject(new ToolError(
            'pg_dump failed: pg_dump: error: Dumping the contents of table "items" failed: server closed the connection',
            1, 'pg_dump: error: Dumping the contents of table "items" failed: server closed the connection',
          )), 20));
        }
        return {
          stdin: new PassThrough(), stdout, done,
          kill: () => {
            killed = true;
            stdout.end();
            reject(new ToolError('pg_dump failed: stopped by SIGTERM', null, ''));
          },
        };
      },
    },
  };
}

async function useCloud(over: { prefix?: string; secretAccessKey?: string } = {}): Promise<ObjectStore> {
  const remote = { ...minio.remote, ...over };
  await settings.setStorage({
    mode: 's3', endpoint: remote.endpoint, region: remote.region, bucket: remote.bucket, prefix: remote.prefix,
    accessKeyId: remote.accessKeyId, secretAccessKey: remote.secretAccessKey, forcePathStyle: true,
  });
  return new ObjectStore({ ...remote, secretAccessKey: minio.remote.secretAccessKey });
}

async function asRole(name: string, password: string, sql: string): Promise<void> {
  const c = new pg.Client({ host: pg18.endpoint.host, port: pg18.endpoint.port, user: name, password, database: name.replaceAll('-', '_') });
  await c.connect();
  try {
    await c.query(sql);
  } finally {
    await c.end();
  }
}

beforeAll(async () => {
  network = await new Network().start();
  [pg18, minio] = await Promise.all([startPg(18, undefined, { network, alias: 'pg18' }), startMinio()]);
  await ensureMetaDatabase(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  meta = createPool(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  await runMigrations(meta, MIGRATIONS_DIR);
  root = await mkdtemp(path.join(tmpdir(), 'basalt-backups-'));
  config = testConfig(pg18, {
    pgVersions: [17, 18], pgPrimaryVersion: 18,
    pgEndpoints: { 17: { host: '127.0.0.1', port: await closedPort() }, 18: pg18.endpoint },
    pgPublishedPorts: { 17: 5417, 18: 5418 }, localBackupDir: root,
  });
  pools = new AdminPools(config);
  registry = new ServerRegistry(meta, config);
  await registry.syncManaged();
  repo = new BackupRepo(meta);
  projectRepo = new ProjectRepo(meta, config.secretKey);
  settings = new BackupSettings(meta, config.secretKey);
  tools = new DockerPgTools(network, (major) => `pg${major}`, pg18.password);
  queue = new JobQueue({ connectPrimary: primaryClient(config), logger: quiet });
  local = new LocalStore(root, { statfs: async () => ({ freeBytes: 500 * GiB, totalBytes: 1000 * GiB }) });
  backups = service();

  const hba = new HbaManager({ store: null, pools, listInternetProjects: (m) => projectRepo.internetProjects(m), logger: quiet });
  const projects = new ProjectService({ repo: projectRepo, settings: new SettingsRepo(meta), pools, hba, meta, config, registry });
  const made = await projects.create({ name: 'shop', majorVersion: 18, internetAccess: false, backupsEnabled: true }, ctx);
  shop = made.project;
  await asRole('shop', made.password, `
    create table items (id int primary key, name text not null);
    insert into items select i, 'item ' || i from generate_series(1, 5000) i;
    create view expensive as select id from items where id > 4000;`);
  blog = (await projects.create({ name: 'blog', majorVersion: 18, internetAccess: false, backupsEnabled: true }, ctx)).project;
  projects.close();
  // Postgres 17 is down: its project exists only as a row.
  const server17 = (await registry.managedServer(17))!;
  const row = await projectRepo.insertCreating({
    name: 'legacy', displayName: 'legacy', serverId: server17.id, dbName: 'legacy', roleName: 'legacy',
    internetAccess: false, backupsEnabled: true, connectionLimit: 10, editorTimeoutSeconds: 30, retentionDays: 14,
  });
  await projectRepo.markReady(row.id, 'unused-password');
  legacy = (await projectRepo.getReady('legacy'))!;
}, 180_000);

afterAll(async () => {
  await pools?.closeAll();
  await meta?.end();
  await Promise.all([pg18?.stop(), minio?.stop()]);
  await network?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  // Nothing saved: the default, this VPS's folder.
  await meta.query("delete from setting where key = 'backup_storage'");
});

describe('BackupService', () => {
  it('with nothing saved, a manual backup writes a pg_dump archive to the local folder whose sha256 matches the file', async () => {
    const before = new Date();
    const started = await backups.startManual('shop', ctx);
    expect(started).toMatchObject({
      status: 'running', kind: 'manual', location: 'local', projectId: shop.id, projectName: 'shop', dbName: 'shop',
      roleName: 'shop', majorVersion: 18, attempt: 1, sizeBytes: null, sha256: null, dbSizeBytes: null,
    });
    expect(started.storageKey).toMatch(new RegExp(`^projects/shop/${KEY_STAMP}-manual-${started.id}\\.dump$`));
    // The key's timestamp is UTC.
    const keyTime = new Date(started.storageKey.slice('projects/shop/'.length, 'projects/shop/'.length + 20)
      .replace(/T(\d{2})-(\d{2})-(\d{2})Z/, 'T$1:$2:$3Z'));
    expect(Math.abs(keyTime.getTime() - before.getTime())).toBeLessThan(60_000);

    const done = await settle(started.id);
    expect(done).toMatchObject({ status: 'succeeded', error: null });
    const file = await readFile(path.join(root, done.storageKey));
    expect(file.subarray(0, 5).toString('latin1')).toBe('PGDMP');
    expect(done.sizeBytes).toBe(file.length);
    expect(done.sha256).toBe(sha256(file));
    // The database's own size, recorded for restores: a later restore must find room for all of it (final review I1).
    expect(done.dbSizeBytes).toBeGreaterThan(1024 * 1024);
    expect((await filesIn(root)).filter((f) => f.endsWith('.partial'))).toEqual([]);
    expect(await audits('backup.manual')).toEqual([{ target: 'shop', ip: ctx.ip, detail: { backupId: started.id } }]);
  });

  it('with cloud storage saved, a backup goes to the bucket and older local backups stay downloadable', async () => {
    const onVps = await backups.backupProject(shop, 'manual');
    expect(onVps).toMatchObject({ status: 'succeeded', location: 'local' });

    const bucket = await useCloud();
    const inCloud = await backups.backupProject(shop, 'scheduled', { attempt: 2 });
    expect(inCloud).toMatchObject({ status: 'succeeded', kind: 'scheduled', attempt: 2, location: bucket.location() });
    expect(inCloud.location).toBe(`s3|${minio.remote.endpoint}|${minio.remote.bucket}|test/`);
    expect(inCloud.storageKey).toMatch(new RegExp(`^projects/shop/${KEY_STAMP}-scheduled-${inCloud.id}\\.dump$`));
    const object = await readAll(await bucket.get(inCloud.storageKey));
    expect(object.subarray(0, 5).toString('latin1')).toBe('PGDMP');
    expect(sha256(object)).toBe(inCloud.sha256);
    expect(object.length).toBe(inCloud.sizeBytes);
    expect(inCloud.dbSizeBytes).toBeGreaterThan(1024 * 1024);
    expect(await exists(path.join(root, inCloud.storageKey))).toBe(false);

    // The VPS copy still downloads from the folder, whatever the setting says.
    const fromVps = await backups.openDownload(onVps.id, ctx);
    expect(fromVps.filename).toBe(`shop-${localStamp(onVps.startedAt)}-manual.dump`);
    expect(fromVps.sizeBytes).toBe(onVps.sizeBytes);
    expect(await readAll(fromVps.stream)).toEqual(await readFile(path.join(root, onVps.storageKey)));
    const fromCloud = await backups.openDownload(inCloud.id, ctx);
    expect(fromCloud.filename).toBe(`shop-${localStamp(inCloud.startedAt)}-scheduled.dump`);
    expect(await readAll(fromCloud.stream)).toEqual(object);
    expect((await audits('backup.downloaded')).slice(-2)).toEqual([
      { target: 'shop', ip: ctx.ip, detail: { backupId: onVps.id } },
      { target: 'shop', ip: ctx.ip, detail: { backupId: inCloud.id } },
    ]);

    // After a move to another folder of the bucket, the older cloud backup is in previous storage; the VPS copy isn't.
    await useCloud({ prefix: 'elsewhere/' });
    expect(await backups.storeAt(inCloud.location)).toBeNull();
    expect(await backups.storeAt('local')).toBe(local);
    await expect(backups.openDownload(inCloud.id, ctx)).rejects.toMatchObject({ status: 409, code: 'not_restorable' });
    expect(await readAll((await backups.openDownload(onVps.id, ctx)).stream)).toHaveLength(onVps.sizeBytes!);
  });

  it('a local backup that would leave less than 15% of the disk free fails without writing', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'basalt-cramped-'));
    try {
      // 150 MiB free of 1000 MiB: any estimate at all would leave less than 15% free.
      const space: DiskSpace = { freeBytes: 150 * MiB, totalBytes: 1000 * MiB };
      const counting = countingTools();
      const svc = service({ local: new LocalStore(dir, { statfs: async () => space }), tools: counting.tools });
      const err = await svc.backupProject(shop, 'manual').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BackupFailed);
      const row = (err as BackupFailed).backup;
      expect(row.status).toBe('failed');
      expect(row.error).toMatch(/^Not enough disk space for this backup: 150\.0 MiB free, 15\d\.\d MiB needed/);
      expect((err as BackupFailed).message).toBe(row.error);
      expect(await repo.get(row.id)).toMatchObject({ status: 'failed', error: row.error, sizeBytes: null });
      expect(counting.runs()).toBe(0);
      expect(await filesIn(dir)).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('a failed upload marks the backup failed with the storage message', async () => {
    const secret = 'wrong-secret-value-0123456789';
    const bucket = await useCloud({ secretAccessKey: secret, prefix: 'denied/' });
    const err = await backups.backupProject(shop, 'manual').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackupFailed);
    const row = (err as BackupFailed).backup;
    expect(row).toMatchObject({
      status: 'failed', error: "Couldn't upload: the storage refused the credentials (403)", sizeBytes: null, sha256: null,
      location: bucket.location(),
    });
    expect(await repo.get(row.id)).toMatchObject({ status: 'failed', error: row.error });
    expect(JSON.stringify(row)).not.toContain(secret);
    await expect(bucket.get(row.storageKey)).rejects.toMatchObject({ kind: 'not_found' });
    // Failed rows aren't downloadable.
    await expect(backups.openDownload(row.id, ctx)).rejects.toMatchObject({ status: 409, code: 'not_restorable' });
  });

  it('a dump of a stopped server fails with "isn\'t running"', async () => {
    const counting = countingTools();
    const log = capturingLogger();
    const err = await service({ tools: counting.tools, logger: log.logger }).backupProject(legacy, 'scheduled').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackupFailed);
    const row = (err as BackupFailed).backup;
    expect(row).toMatchObject({
      status: 'failed', error: "Postgres 17 isn't running", projectName: 'legacy', majorVersion: 17, location: 'local',
    });
    // The log keeps the actual cause.
    expect(log.warnings).toEqual([expect.stringMatching(new RegExp(`^Backup ${row.id}: couldn't reach Postgres 17: .*ECONNREFUSED`))]);
    expect(counting.runs()).toBe(0);
    expect(await exists(path.join(root, row.storageKey))).toBe(false);
  });

  it('a server that answers but refuses the connection fails with the real cause, which is also logged', async () => {
    // A wrong admin password: Postgres 18 is up and serving, so "isn't running" would be wrong.
    const wrong = new AdminPools({ ...config, pgAdminPassword: 'not-the-admin-password' });
    const counting = countingTools();
    try {
      const log = capturingLogger();
      const err = await service({ pools: wrong, tools: counting.tools, logger: log.logger }).backupProject(shop, 'manual')
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(BackupFailed);
      const row = (err as BackupFailed).backup;
      const cause = 'password authentication failed for user "basalt_admin"';
      expect(row).toMatchObject({ status: 'failed', error: `Couldn't connect to Postgres 18: ${cause}` });
      expect(log.warnings).toEqual([`Backup ${row.id}: couldn't reach Postgres 18: ${cause}`]);
    } finally {
      await wrong.closeAll();
    }

    // Any other failure on the way is named too, not passed off as a stopped server.
    const log = capturingLogger();
    const broken = { get: () => { throw new Error('No Postgres endpoint configured for version 18'); } } as unknown as AdminPools;
    const err = await service({ pools: broken, tools: counting.tools, logger: log.logger }).backupProject(shop, 'manual')
      .catch((e: unknown) => e);
    const row = (err as BackupFailed).backup;
    expect(row.error).toBe("Couldn't connect to Postgres 18: No Postgres endpoint configured for version 18");
    expect(log.warnings).toEqual([`Backup ${row.id}: couldn't reach Postgres 18: No Postgres endpoint configured for version 18`]);
    expect(counting.runs()).toBe(0);
  });

  it('a second backup of the same project while one runs is busy', async () => {
    // A job holds "shop" in the queue, as a restore would.
    let release!: () => void;
    const holding = queue.run('shop', () => new Promise<void>((resolve) => { release = resolve; }));
    const rows = await rowCount();
    await expect(backups.startManual('shop', ctx)).rejects.toBeInstanceOf(BackupBusy);
    await expect(backups.backupProject(shop, 'scheduled')).rejects.toMatchObject({ status: 409, code: 'busy' });
    expect(await rowCount()).toBe(rows);

    // Another project isn't busy: its row is written at once and it waits its turn.
    const other = backups.backupProject(blog, 'manual');
    await sleep(500);
    expect(await rowCount()).toBe(rows + 1);
    expect((await repo.listForProject(blog.id, 1))[0]).toMatchObject({ status: 'running' });
    expect(queue.busy('blog')).toBe(true);
    release();
    await holding;
    expect(await other).toMatchObject({ status: 'succeeded', projectName: 'blog' });
    expect(queue.busy('blog')).toBe(false);

    // Two clicks at once: exactly one backup starts.
    const both = await Promise.allSettled([backups.startManual('shop', ctx), backups.startManual('shop', ctx)]);
    const started = both.filter((r) => r.status === 'fulfilled');
    const refused = both.filter((r) => r.status === 'rejected');
    expect(started).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect((refused[0] as PromiseRejectedResult).reason).toBeInstanceOf(BackupBusy);
    expect(await settle((started[0] as PromiseFulfilledResult<BackupRow>).value.id)).toMatchObject({ status: 'succeeded' });
    expect(await rowCount()).toBe(rows + 2);
    expect(queue.busy('shop')).toBe(false);
  });

  it('meta backup and manifest list the latest good backups and verify with the key', async () => {
    // Backups in the VPS folder aren't in the cloud manifest: it lists the current location only.
    await backups.backupProject(blog, 'manual');
    const bucket = await useCloud({ prefix: 'manifest/' });
    await backups.backupProject(shop, 'scheduled');
    const latest = await backups.backupProject(shop, 'manual');
    // A later failure doesn't displace the latest good backup.
    const broken = fakeDump(Buffer.from('PGDMP-partial'), 'fail');
    await expect(service({ tools: broken.tools }).backupProject(shop, 'scheduled')).rejects.toBeInstanceOf(BackupFailed);

    const now = new Date('2026-12-22T03:04:05.678Z');
    const svc = service({ clock: () => now });
    const metaRow = await svc.backupMeta();
    expect(metaRow).toMatchObject({
      status: 'succeeded', kind: 'meta', projectId: null, projectName: null, roleName: null, dbName: 'basalt',
      majorVersion: 18, location: bucket.location(),
    });
    expect(metaRow.storageKey).toBe(`basalt/2026-12-22T03-04-05Z-meta-${metaRow.id}.dump`);
    const dump = await readAll(await bucket.get(metaRow.storageKey));
    expect(dump.subarray(0, 5).toString('latin1')).toBe('PGDMP');
    expect(sha256(dump)).toBe(metaRow.sha256);
    const download = await svc.openDownload(metaRow.id, ctx);
    expect(download.filename).toBe(`basalt-${localStamp(metaRow.startedAt)}-meta.dump`);
    download.stream.destroy();

    await svc.writeManifest();
    const signed = await bucket.getJson<SignedManifest>(MANIFEST_KEY);
    expect(verifyManifest(config.secretKey, signed)).toBe(true);
    expect(verifyManifest(randomBytes(32), signed)).toBe(false);
    expect(signed.body).toEqual({
      version: 1, writtenAt: now.toISOString(), primaryMajor: 18,
      meta: { key: metaRow.storageKey, sha256: metaRow.sha256, at: metaRow.startedAt.toISOString() },
      // blog's only backup is on the VPS and legacy has none: neither is listed.
      projects: [{
        name: 'shop', majorVersion: 18, dbName: 'shop', roleName: 'shop',
        backup: { key: latest.storageKey, sha256: latest.sha256, at: latest.startedAt.toISOString() },
      }],
    });
  });

  it('the manifest skips pre-restore and pre-delete backups', async () => {
    // Right after a replace, the newest backup is the state the owner rolled back from; recovery must not bring it back.
    const bucket = await useCloud({ prefix: 'rolled-back/' });
    const nightly = await backups.backupProject(shop, 'scheduled');
    await backups.backupProject(shop, 'pre-restore');
    await backups.backupProject(shop, 'pre-delete');
    await backups.writeManifest();
    const signed = await bucket.getJson<SignedManifest>(MANIFEST_KEY);
    expect(verifyManifest(config.secretKey, signed)).toBe(true);
    expect(signed.body.projects).toEqual([{
      name: 'shop', majorVersion: 18, dbName: 'shop', roleName: 'shop',
      backup: { key: nightly.storageKey, sha256: nightly.sha256, at: nightly.startedAt.toISOString() },
    }]);
    expect(signed.body.meta).toBeNull();
  });

  it('startup recovery marks running rows failed', async () => {
    const stuck = await repo.insertRunning({
      projectId: shop.id, projectName: 'shop', dbName: 'shop', roleName: 'shop', majorVersion: 18, kind: 'scheduled',
      location: 'local', storageKey: 'projects/shop/2026-12-22T03-00-00Z-scheduled-stuck.dump',
    });
    // What a crash mid-dump leaves in the folder.
    const partial = path.join(root, `${stuck.storageKey}.partial`);
    await mkdir(path.dirname(partial), { recursive: true });
    await writeFile(partial, 'PGDMP half an archive');
    const elsewhere = await repo.insertRunning({
      projectId: null, projectName: null, dbName: 'basalt', roleName: null, majorVersion: 18, kind: 'meta',
      location: 's3|https://gone.example.com|old-bucket|', storageKey: 'basalt/2026-12-22T03-05-00Z-meta-stuck.dump',
    });
    const good = await backups.backupProject(blog, 'manual');
    // Running rows aren't downloadable.
    await expect(backups.openDownload(stuck.id, ctx)).rejects.toMatchObject({ status: 409, code: 'not_restorable' });

    await backups.recoverInterrupted();
    for (const id of [stuck.id, elsewhere.id]) {
      const row = (await repo.get(id))!;
      expect(row).toMatchObject({ status: 'failed', error: 'Interrupted by a restart' });
      expect(row.finishedAt).toBeInstanceOf(Date);
    }
    expect(await exists(partial)).toBe(false);
    expect(await repo.get(good.id)).toMatchObject({ status: 'succeeded' });
    expect(await exists(path.join(root, good.storageKey))).toBe(true);
  });

  it('the queue runs jobs one at a time and honours the advisory lock held by another session', async () => {
    let connects = 0;
    const connect = primaryClient(config);
    const q = new JobQueue({ connectPrimary: () => { connects++; return connect(); }, logger: quiet, retryMs: 100 });
    const other = await connect();
    try {
      const lockFree = async (): Promise<boolean> => {
        const { rows } = await other.query<{ ok: boolean }>('select pg_try_advisory_lock($1) as ok', [JOB_LOCK]);
        if (rows[0]!.ok) await other.query('select pg_advisory_unlock($1)', [JOB_LOCK]);
        return rows[0]!.ok;
      };
      const events: string[] = [];
      const job = (n: number) => async (): Promise<number> => {
        events.push(`start ${n}`);
        expect(await lockFree()).toBe(false); // held by the job's own session
        await sleep(50);
        events.push(`end ${n}`);
        return n;
      };
      const results = Promise.all([q.run('a', job(1)), q.run('b', job(2)), q.run(null, job(3))]);
      expect(q.busy('a')).toBe(true);
      expect(q.busy('b')).toBe(true);
      expect(q.busy('c')).toBe(false);
      expect(await results).toEqual([1, 2, 3]);
      expect(events).toEqual(['start 1', 'end 1', 'start 2', 'end 2', 'start 3', 'end 3']);
      expect(connects).toBe(3); // a session of its own for each job
      expect(q.busy('a')).toBe(false);
      expect(await lockFree()).toBe(true);

      // A failing job doesn't stop the queue.
      await expect(q.run('a', async () => { throw new Error('boom'); })).rejects.toThrow('boom');
      expect(q.busy('a')).toBe(false);

      // Another process (disaster recovery) holds the lock: the job waits for it.
      await other.query('select pg_advisory_lock($1)', [JOB_LOCK]);
      let ran = false;
      const waiting = q.run('a', async () => { ran = true; });
      await sleep(500);
      expect(ran).toBe(false);
      expect(q.busy('a')).toBe(true);
      await other.query('select pg_advisory_unlock($1)', [JOB_LOCK]);
      await waiting;
      expect(ran).toBe(true);
      expect(await lockFree()).toBe(true);
    } finally {
      await other.end();
    }
  });

  it('shutdown kills the running pg_dump, fails the queued backup without starting it, and takes no new jobs', async () => {
    const q = new JobQueue({ connectPrimary: primaryClient(config), logger: quiet });
    const hung = fakeDump(Buffer.alloc(1024, 1), 'hang');
    let started = 0;
    const stoppable = new StoppablePgTools({ run: (tool, target, args) => { started++; return hung.tools.run(tool, target, args); } });
    const svc = service({ tools: stoppable, queue: q });
    const first = svc.backupProject(shop, 'manual').catch((e: unknown) => e);
    const second = svc.backupProject(blog, 'manual').catch((e: unknown) => e);
    for (let i = 0; started === 0 && i < 200; i++) await sleep(50);
    expect(started).toBe(1);
    expect(q.idle()).toBe(false);

    stoppable.stop();
    await q.shutdown();
    expect(hung.killed()).toBe(true);
    expect(started).toBe(1); // the queued backup never started a tool
    expect(q.idle()).toBe(true);
    const [a, b] = [await first, await second];
    expect(a).toBeInstanceOf(BackupFailed);
    expect((a as BackupFailed).backup.error).toBe('pg_dump was stopped because Basaltdb is shutting down');
    expect(await exists(path.join(root, (a as BackupFailed).backup.storageKey))).toBe(false);
    expect(b).toBeInstanceOf(BackupFailed);
    expect((b as BackupFailed).backup.error).toBe("Couldn't start the backup: Basaltdb is shutting down");

    await expect(q.run(null, async () => 1)).rejects.toThrow('Basaltdb is shutting down');
    expect(() => stoppable.run('pg_dump', { major: 18, database: 'shop' }, [])).toThrow('Basaltdb is shutting down');
    expect(q.idle()).toBe(true);
  });

  it("shutdown doesn't wait out a job that is waiting for another process's lock", async () => {
    const other = await primaryClient(config)();
    try {
      await other.query('select pg_advisory_lock($1)', [JOB_LOCK]);
      const q = new JobQueue({ connectPrimary: primaryClient(config), logger: quiet, retryMs: 60_000 });
      let ran = false;
      const waiting = q.run('a', async () => { ran = true; });
      waiting.catch(() => {});
      await sleep(300);
      const t0 = Date.now();
      await q.shutdown();
      expect(Date.now() - t0).toBeLessThan(5000);
      await expect(waiting).rejects.toThrow('Basaltdb is shutting down');
      expect(ran).toBe(false);
      expect(q.busy('a')).toBe(false);
    } finally {
      await other.end();
    }
  });

  it("a tool that can't start fails the row instead of throwing past it", async () => {
    // PgTools.run throws synchronously for a version without an endpoint or a refused database name.
    const svc = service({ tools: { run: () => { throw new Error('No Postgres endpoint configured for version 18'); } } });
    const err = await svc.backupProject(shop, 'manual').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackupFailed);
    expect((err as BackupFailed).backup).toMatchObject({
      status: 'failed', error: "pg_dump couldn't start: No Postgres endpoint configured for version 18",
    });
    expect(await exists(path.join(root, (err as BackupFailed).backup.storageKey))).toBe(false);
  });

  it('a pg_dump that fails part-way leaves no file or object behind and fails with its stderr', async () => {
    for (const mode of ['local', 'cloud'] as const) {
      const bucket = mode === 'cloud' ? await useCloud({ prefix: 'partway/' }) : null;
      const broken = fakeDump(Buffer.from(`PGDMP${'x'.repeat(4096)}`), 'fail');
      const err = await service({ tools: broken.tools }).backupProject(shop, 'manual').catch((e: unknown) => e);
      expect(err, mode).toBeInstanceOf(BackupFailed);
      const row = (err as BackupFailed).backup;
      expect(row.error, mode).toBe(
        'pg_dump failed: pg_dump: error: Dumping the contents of table "items" failed: server closed the connection',
      );
      if (bucket) {
        await expect(bucket.get(row.storageKey)).rejects.toMatchObject({ kind: 'not_found' });
      } else {
        expect(await exists(path.join(root, row.storageKey))).toBe(false);
        expect(await exists(path.join(root, `${row.storageKey}.partial`))).toBe(false);
      }
    }
  });

  it('a storage failure kills pg_dump and fails the row with the storage message', async () => {
    // The folder can't be created (a file is in the way), so the write fails while the tool still has output.
    const blocked = path.join(root, 'blocked');
    await writeFile(blocked, 'not a folder');
    const hung = fakeDump(Buffer.alloc(64 * 1024, 1), 'hang');
    const svc = service({ tools: hung.tools, local: new LocalStore(blocked, { statfs: async () => ({ freeBytes: 500 * GiB, totalBytes: 1000 * GiB }) }) });
    const err = await svc.backupProject(shop, 'manual').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(BackupFailed);
    expect(hung.killed()).toBe(true);
    expect((err as BackupFailed).backup.error).toMatch(/^Couldn't save on this VPS: couldn't write to /);
  });
});
