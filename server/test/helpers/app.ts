import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { Network, type StartedNetwork } from 'testcontainers';
import { AdminRepo } from '../../src/auth/admin-repo.js';
import { SessionStore } from '../../src/auth/sessions.js';
import { LoginThrottle } from '../../src/auth/throttle.js';
import { LocalStore } from '../../src/backups/local-store.js';
import type { ObjectStore } from '../../src/backups/object-store.js';
import { StoppablePgTools } from '../../src/backups/pg-tools.js';
import { JobQueue, primaryClient } from '../../src/backups/queue.js';
import { BackupRepo, NightlyRunRepo, RestoreJobRepo } from '../../src/backups/repo.js';
import { RestoreService } from '../../src/backups/restore.js';
import { BackupScheduler } from '../../src/backups/scheduler.js';
import { BackupService } from '../../src/backups/service.js';
import { BackupSettings, type RemoteConfig } from '../../src/backups/settings.js';
import type { Config } from '../../src/config.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../../src/db/meta.js';
import { HbaManager } from '../../src/hba/manager.js';
import { buildApp, type AppDeps } from '../../src/http/app.js';
import { Adoption } from '../../src/projects/adopt.js';
import type { AdoptedDb } from '../../src/projects/adopted-db.js';
import { ProjectRepo } from '../../src/projects/repo.js';
import { ProjectService } from '../../src/projects/service.js';
import { ProjectStats } from '../../src/projects/stats.js';
import { SampleRepo } from '../../src/monitoring/repo.js';
import { MonitoringService } from '../../src/monitoring/service.js';
import { AdminPools } from '../../src/servers/admin-pools.js';
import { ConnectedServers, type ConnectedServersOptions } from '../../src/servers/connected.js';
import { ServerRegistry } from '../../src/servers/registry.js';
import { SettingsRepo } from '../../src/settings/settings-repo.js';
import { QueryHistoryRepo, SavedQueryRepo } from '../../src/sql/repo.js';
import { SqlRunner } from '../../src/sql/runner.js';
import { SqlService } from '../../src/sql/service.js';
import { DockerPgTools } from './docker-pg-tools.js';
import { startPg, type TestPg } from './pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../src/db/migrations', import.meta.url));
const TEST_KEY = Buffer.alloc(32, 7);
const GiB = 1024 ** 3;
const quiet = { info: () => {}, warn: () => {}, error: () => {} };

export function testConfig(pgc: TestPg, overrides: Partial<Config> = {}): Config {
  return {
    httpPort: 0, publicOrigin: 'https://db.test', cookieSecure: true, trustProxy: false,
    secretKey: TEST_KEY, setupToken: 't'.repeat(32),
    pgAdminUser: pgc.user, pgAdminPassword: pgc.password,
    pgVersions: [18], pgPrimaryVersion: 18, pgEndpoints: { 18: pgc.endpoint }, pgPublishedPorts: { 18: 5418 },
    hbaDir: null, netSubnet: null, netGateway: null,
    metaDatabase: 'basalt', staticDir: null, diskPath: '/', procRoot: '/proc',
    ...overrides,
  };
}

/** The `basalt_session=<token>` pair from a response's set-cookie, ready for a request `cookie` header. */
export function cookieFrom(res: { cookies: Array<{ name: string; value: string }> }): string {
  const c = res.cookies.find((x) => x.name === 'basalt_session');
  if (!c) throw new Error('no basalt_session cookie in response');
  return `${c.name}=${c.value}`;
}

export interface TestClock { now(): number; advance(ms: number): void }

export interface AdminSession { token: string; cookie: string; csrfToken: string; headers: { cookie: string; 'x-csrf-token': string } }

/** What the fake disk under the backup folder reports (LocalStore.disk). */
export const TEST_DISK = { freeBytes: 500 * GiB, totalBytes: 1000 * GiB };

export interface TestApp {
  app: FastifyInstance; deps: AppDeps; pg: TestPg; clock: TestClock;
  /** The real registry, project service and stats, wired to the test container as the managed server for version 18. */
  registry: ServerRegistry; projects: ProjectService; pools: AdminPools;
  /** The backup folder (config.localBackupDir), a fresh temporary folder. */
  localDir: string;
  /** The app's network, for another server its tools must reach. */
  network: StartedNetwork;
  /** A fresh admin session (bypassing login), with the cookie and CSRF headers for requests. */
  adminSession(): Promise<AdminSession>;
  close(): Promise<void>;
}

/**
 * Wired like start.ts, backups included: pg_dump and pg_restore run in throwaway containers (DockerPgTools) on a
 * network of the app's own, where the server is `pg18`. Does not call ready(): tests add routes first, then
 * `await app.ready()`. `storeFor`: how BackupService reaches cloud storage (default: a real ObjectStore).
 */
export async function makeTestApp(
  opts: { staticDir?: string; trustProxy?: Config['trustProxy']; proxyLookup?: AppDeps['proxyLookup']; storeFor?: (c: RemoteConfig) => ObjectStore; adoptedDb?: AdoptedDb;
    /** Where a connected server's host name leads (ConnectedServersOptions.lookup). */
    lookup?: ConnectedServersOptions['lookup'] } = {},
): Promise<TestApp> {
  const network: StartedNetwork = await new Network().start();
  let container: TestPg | undefined;
  let pool: pg.Pool | undefined;
  let localDir: string | undefined;
  try {
    container = await startPg(18, undefined, { network, alias: 'pg18' });
    await ensureMetaDatabase(container.endpoint, container.user, container.password, 'basalt');
    pool = createPool(container.endpoint, container.user, container.password, 'basalt');
    await runMigrations(pool, MIGRATIONS_DIR);
    localDir = await mkdtemp(path.join(tmpdir(), 'basalt-app-'));
    const config = testConfig(container, {
      staticDir: opts.staticDir ?? null, trustProxy: opts.trustProxy ?? false, localBackupDir: localDir,
    });
    // Frozen: a ticking clock could cross a 30 s TOTP boundary between code generation and verification.
    let t = Date.now();
    const clock: TestClock = { now: () => t, advance: (ms) => { t += ms; } };
    const sessions = new SessionStore(pool, () => new Date(clock.now()));
    const vps = { latest: () => ({ cpuPercent: null, memTotalBytes: null, memUsedBytes: null, diskTotalBytes: null, diskUsedBytes: null, sampledAt: new Date(0).toISOString() }) };
    const connected: ConnectedServers = new ConnectedServers({
      meta: pool, config, pools: () => pools, busy: (name) => queue.busy(name), ...(opts.lookup ? { lookup: opts.lookup } : {}),
    });
    const pools: AdminPools = new AdminPools(config, connected);
    const repo = new ProjectRepo(pool, config.secretKey);
    const registry = new ServerRegistry(pool, config, { connected });
    await registry.syncManaged();
    await connected.load();
    const settings = new SettingsRepo(pool);
    const hba = new HbaManager({ store: null, pools, listInternetProjects: (m) => repo.internetProjects(m), logger: quiet });

    const backupSettings = new BackupSettings(pool, config.secretKey);
    const backupRepo = new BackupRepo(pool);
    const restoreJobs = new RestoreJobRepo(pool);
    const local = new LocalStore(localDir, { statfs: async () => TEST_DISK });
    const tools = new StoppablePgTools(new DockerPgTools(network, (major) => `pg${major}`, container.password));
    const queue = new JobQueue({ connectPrimary: primaryClient(config), logger: quiet });
    const backupService = new BackupService({
      repo: backupRepo, projects: repo, settings: backupSettings, tools, queue, meta: pool, config, registry, pools,
      logger: quiet, local, ...(opts.storeFor ? { storeFor: opts.storeFor } : {}),
    });
    const adoption = new Adoption({ meta: pool, repo, pools, connected, settings, backupSettings });
    const projects = new ProjectService({
      repo, settings, pools, hba, meta: pool, config, registry, backupSettings,
      backups: { service: backupService, queue, repo: backupRepo }, adoption,
      replacing: async (id) => (await restoreJobs.listRunning()).some((j) => j.mode === 'replace' && j.targetProjectId === id),
    });
    const restoreService = new RestoreService({
      backups: backupService, repo: backupRepo, jobs: restoreJobs, projects, projectRepo: repo, tools, queue, pools,
      registry, settings, vps, meta: pool, config, logger: quiet, local, ...(opts.adoptedDb ? { adoptedDb: opts.adoptedDb } : {}),
    });
    const scheduler = new BackupScheduler({
      backups: backupService, repo: backupRepo, runs: new NightlyRunRepo(pool), projects: repo, settings: backupSettings,
      restores: restoreJobs, logger: quiet,
    });
    const runner = new SqlRunner({ config, pools });
    const sql = new SqlService({
      config, meta: pool, projects, projectRepo: repo, runner, backups: backupRepo, restores: restoreJobs,
      saved: new SavedQueryRepo(pool), history: new QueryHistoryRepo(pool), logger: quiet, servers: pools,
    });
    const stats = new ProjectStats({ pools, registry, vps, backups: { repo: backupRepo, settings: backupSettings } });
    const deps: AppDeps = {
      config, meta: pool, admins: new AdminRepo(pool, config.secretKey), sessions,
      throttle: new LoginThrottle(),
      servers: registry, connected, adoption, vps, projects, settings,
      stats, monitoring: new MonitoringService({ meta: pool, projects, stats, pools, samples: new SampleRepo(pool) }),
      backups: { service: backupService, repo: backupRepo, queue, local },
      restores: { service: restoreService, jobs: restoreJobs },
      scheduler, backupSettings, sql,
      clock: () => clock.now(),
      logger: false,
      ...(opts.proxyLookup ? { proxyLookup: opts.proxyLookup } : {}),
    };
    const app = await buildApp(deps);
    const p = pool;
    const c = container;
    const dir = localDir;
    return {
      app, deps, pg: container, clock, registry, projects, pools, localDir, network,
      adminSession: async () => {
        const { token, session } = await sessions.create('admin', { ip: '127.0.0.1', userAgent: 'test' });
        const cookie = `basalt_session=${token}`;
        return { token, cookie, csrfToken: session.csrfToken, headers: { cookie, 'x-csrf-token': session.csrfToken } };
      },
      // In start.ts's order: the scheduler stops, the queue drains (its running tool killed), then the rest closes.
      close: async () => {
        const schedulerStopped = scheduler.stop();
        tools.stop();
        await queue.shutdown();
        await schedulerStopped;
        projects.close();
        await runner.stop();
        await app.close();
        await pools.closeAll();
        await p.end();
        await c.stop();
        await network.stop();
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    await pool?.end().catch(() => {});
    await container?.stop().catch(() => {});
    await network.stop().catch(() => {});
    if (localDir) await rm(localDir, { recursive: true, force: true }).catch(() => {});
    throw e;
  }
}
