import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { Network, type StartedNetwork } from 'testcontainers';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { LocalStore } from '../src/backups/local-store.js';
import { ToolError, type PgTools, type ToolRun } from '../src/backups/pg-tools.js';
import { JobQueue, primaryClient } from '../src/backups/queue.js';
import { BackupRepo } from '../src/backups/repo.js';
import { BackupService } from '../src/backups/service.js';
import { BackupSettings } from '../src/backups/settings.js';
import type { Config } from '../src/config.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { HbaManager } from '../src/hba/manager.js';
import { ProjectRepo } from '../src/projects/repo.js';
import { ProjectService } from '../src/projects/service.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { ServerRegistry } from '../src/servers/registry.js';
import { SettingsRepo } from '../src/settings/settings-repo.js';
import { testConfig } from './helpers/app.js';
import { DockerPgTools } from './helpers/docker-pg-tools.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));
const GiB = 1024 ** 3;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };
const ctx = { ip: '203.0.113.9' };
const DAY = 86_400_000;

let network: StartedNetwork;
let pg18: TestPg;
let meta: pg.Pool;
let config: Config;
let pools: AdminPools;
let registry: ServerRegistry;
let backupRepo: BackupRepo;
let projectRepo: ProjectRepo;
let queue: JobQueue;
let tools: DockerPgTools;
let root: string;
let backups: BackupService;
let projects: ProjectService;
let n = 0;

/** A pg_dump that breaks part-way. */
const brokenTools: PgTools = {
  run: (): ToolRun => {
    const stdout = new PassThrough();
    let reject!: (e: Error) => void;
    const done = new Promise<void>((_r, rj) => { reject = rj; });
    done.catch(() => {});
    stdout.write(Buffer.from('PGDMP-partial'));
    stdout.end();
    stdout.once('end', () => setTimeout(() => reject(new ToolError('pg_dump failed: server closed the connection', 1, 'pg_dump: error: server closed the connection')), 20));
    return { stdin: new PassThrough(), stdout, done, kill: () => {} };
  },
};

function makeProjects(backupService: BackupService): ProjectService {
  const hba = new HbaManager({ store: null, pools, listInternetProjects: (m) => projectRepo.internetProjects(m), logger: quiet });
  return new ProjectService({
    repo: projectRepo, settings: new SettingsRepo(meta), pools, hba, meta, config, registry, logger: quiet,
    backups: { service: backupService, queue, repo: backupRepo },
  });
}

async function newProject(name = `del${++n}`) {
  const made = await projects.create({ name, majorVersion: 18, internetAccess: false, backupsEnabled: true }, ctx);
  return made.project;
}

async function dbExists(db: string): Promise<boolean> {
  return ((await meta.query('select 1 from pg_database where datname = $1', [db])).rowCount ?? 0) > 0;
}

async function deletedAudit(target: string): Promise<Array<{ detail: unknown }>> {
  return (await meta.query("select detail from audit_log where action = 'project.deleted' and target = $1", [target])).rows;
}

async function rejection(p: Promise<unknown>): Promise<{ status: number; code: string; message: string }> {
  try { await p; } catch (e) { return e as { status: number; code: string; message: string }; }
  throw new Error('expected rejection');
}

beforeAll(async () => {
  network = await new Network().start();
  pg18 = await startPg(18, undefined, { network, alias: 'pg18' });
  await ensureMetaDatabase(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  meta = createPool(pg18.endpoint, pg18.user, pg18.password, 'basalt');
  await runMigrations(meta, MIGRATIONS_DIR);
  root = await mkdtemp(path.join(tmpdir(), 'basalt-del-'));
  config = testConfig(pg18, { localBackupDir: root });
  pools = new AdminPools(config);
  registry = new ServerRegistry(meta, config);
  await registry.syncManaged();
  backupRepo = new BackupRepo(meta);
  projectRepo = new ProjectRepo(meta, config.secretKey);
  tools = new DockerPgTools(network, (major) => `pg${major}`, pg18.password);
  queue = new JobQueue({ connectPrimary: primaryClient(config), logger: quiet });
  const local = new LocalStore(root, { statfs: async () => ({ freeBytes: 500 * GiB, totalBytes: 1000 * GiB }) });
  const build = (t: PgTools) => new BackupService({
    repo: backupRepo, projects: projectRepo, settings: new BackupSettings(meta, config.secretKey), tools: t, queue, meta, config,
    registry, pools, logger: quiet, local,
  });
  backups = build(tools);
  projects = makeProjects(backups);
  (globalThis as { __brokenBackups?: BackupService }).__brokenBackups = build(brokenTools);
}, 180_000);

afterAll(async () => {
  projects?.close();
  await pools?.closeAll();
  await meta?.end();
  await pg18?.stop();
  await network?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(async () => {
  await meta.query("delete from setting where key = 'backup_storage'");
});

describe('delete with a pre-delete backup', () => {
  it('delete takes a pre-delete backup and keeps the project\'s backups until its retention', async () => {
    const p = await newProject();
    const before = Date.now();
    await projects.remove(p.name, p.name, ctx);
    const after = Date.now();

    expect(await dbExists(p.dbName)).toBe(false);
    expect(await projectRepo.getReady(p.name)).toBeNull();
    const rows = (await meta.query<{ kind: string; status: string; project_id: number | null; project_name: string; expires_at: Date }>(
      "select kind, status, project_id, project_name, expires_at from backup where project_name = $1", [p.name])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'pre-delete', status: 'succeeded', project_id: null });
    const expires = rows[0]!.expires_at.getTime();
    expect(expires).toBeGreaterThanOrEqual(before + p.retentionDays * DAY - 1000);
    expect(expires).toBeLessThanOrEqual(after + p.retentionDays * DAY + 1000);
    expect((await deletedAudit(p.name)).map((r) => r.detail)).toEqual([{ backup: 'taken' }]);
  });

  it('a failed pre-delete backup stops the delete with backup_failed and the project still works', async () => {
    const p = await newProject();
    const failing = makeProjects((globalThis as { __brokenBackups?: BackupService }).__brokenBackups!);
    const e = await rejection(failing.remove(p.name, p.name, ctx));
    failing.close();
    expect(e).toMatchObject({ status: 502, code: 'backup_failed' });
    expect(e.message).toContain('server closed the connection');

    expect(await dbExists(p.dbName)).toBe(true);
    expect((await projectRepo.getReady(p.name))?.status).toBe('ready');
    expect(await deletedAudit(p.name)).toEqual([]);
    const c = new pg.Client({ host: pg18.endpoint.host, port: pg18.endpoint.port, user: p.roleName, password: (await projectRepo.getPassword(p.id))!, database: p.dbName });
    await c.connect();
    expect((await c.query('select 1 as one')).rows[0]).toEqual({ one: 1 });
    await c.end();
    // A later delete with a working backup goes through.
    await projects.remove(p.name, p.name, ctx);
    expect(await dbExists(p.dbName)).toBe(false);
  });

  it('skipBackup deletes without a backup and audits backup: skipped', async () => {
    const p = await newProject();
    await projects.remove(p.name, p.name, ctx, { skipBackup: true });
    expect(await dbExists(p.dbName)).toBe(false);
    expect((await meta.query('select 1 from backup where project_name = $1', [p.name])).rowCount).toBe(0);
    expect((await deletedAudit(p.name)).map((r) => r.detail)).toEqual([{ backup: 'skipped' }]);
  });

  it('with nothing saved, the pre-delete backup goes to the local folder', async () => {
    const p = await newProject();
    await projects.remove(p.name, p.name, ctx);
    const row = (await meta.query<{ location: string; storage_key: string }>('select location, storage_key from backup where project_name = $1', [p.name])).rows[0]!;
    expect(row.location).toBe('local');
    const files = (await readdir(root, { recursive: true })).map((f) => f.split(path.sep).join('/'));
    expect(files).toContain(row.storage_key);
  });

  it('startup recovery of a project stuck in deleting keeps its backups until its retention', async () => {
    const p = await newProject();
    await backups.backupProject(p, 'manual');
    // A crash after the delete began: the row is left in deleting.
    await projectRepo.setStatus(p.id, 'deleting');
    const before = Date.now();
    await projects.recoverInterrupted();
    const after = Date.now();

    expect(await dbExists(p.dbName)).toBe(false);
    const rows = (await meta.query<{ project_id: number | null; expires_at: Date | null }>(
      'select project_id, expires_at from backup where project_name = $1', [p.name])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.project_id).toBeNull();
    const expires = rows[0]!.expires_at!.getTime();
    expect(expires).toBeGreaterThanOrEqual(before + p.retentionDays * DAY - 1000);
    expect(expires).toBeLessThanOrEqual(after + p.retentionDays * DAY + 1000);
  });

  it('delete while a backup of the project runs is busy', async () => {
    const p = await newProject();
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const holding = queue.run(p.name, () => gate);
    try {
      const e = await rejection(projects.remove(p.name, p.name, ctx));
      expect(e).toMatchObject({ status: 409, code: 'busy' });
      expect(await dbExists(p.dbName)).toBe(true);
      expect((await projectRepo.getReady(p.name))?.status).toBe('ready');
      expect((await meta.query('select 1 from backup where project_name = $1', [p.name])).rowCount).toBe(0);
    } finally {
      release();
      await holding;
    }
    await projects.remove(p.name, p.name, ctx, { skipBackup: true });
  });
});
