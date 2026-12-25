import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import type pg from 'pg';
import { AdminRepo } from './auth/admin-repo.js';
import { SessionStore } from './auth/sessions.js';
import { LoginThrottle } from './auth/throttle.js';
import { LocalStore, type DiskSpace } from './backups/local-store.js';
import { LocalPgTools, StoppablePgTools, type PgTools } from './backups/pg-tools.js';
import { JobQueue, primaryClient } from './backups/queue.js';
import { BackupRepo, NightlyRunRepo, RestoreJobRepo } from './backups/repo.js';
import { RestoreService } from './backups/restore.js';
import { BackupScheduler } from './backups/scheduler.js';
import { BackupService } from './backups/service.js';
import { BackupSettings } from './backups/settings.js';
import type { Config } from './config.js';
import { createPool, ensureMetaDatabase, runMigrations, waitForPostgres } from './db/meta.js';
import { VpsSampler } from './health/vps.js';
import { HbaManager } from './hba/manager.js';
import { FileHbaStore } from './hba/store.js';
import { buildApp } from './http/app.js';
import { SampleRepo } from './monitoring/repo.js';
import { MetricsSampler } from './monitoring/sampler.js';
import { MonitoringService } from './monitoring/service.js';
import { Adoption } from './projects/adopt.js';
import { ProjectRepo } from './projects/repo.js';
import { ProjectService } from './projects/service.js';
import { ProjectStats } from './projects/stats.js';
import { AdminPools } from './servers/admin-pools.js';
import { ConnectedServers } from './servers/connected.js';
import { ServerRegistry } from './servers/registry.js';
import { SettingsRepo } from './settings/settings-repo.js';
import { QueryHistoryRepo, SavedQueryRepo } from './sql/repo.js';
import { SqlRunner } from './sql/runner.js';
import { SqlService } from './sql/service.js';
import { checkNoRecoveryInProgress, checkPrimaryVersion, checkRemovedVersions, checkSecretKey, RecoveryInProgress } from './startup/guards.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('./db/migrations', import.meta.url));

const stderrLogger = {
  info: (msg: string) => void process.stderr.write(`${msg}\n`),
  warn: (msg: string) => void process.stderr.write(`warn: ${msg}\n`),
  error: (msg: string) => void process.stderr.write(`error: ${msg}\n`),
};
const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export interface RunningServer { app: FastifyInstance; url: string; close(): Promise<void> }

/**
 * startServer, except that while a disaster recovery is partway it waits (trying again every `pollMs`) instead of
 * failing: exiting would put the container into a restart loop, where `docker compose exec … restore-from-storage`,
 * the only way to finish the recovery, can't reach it (final review I5). Resolves null when `signal` aborts first.
 */
export async function startWhenRecovered(
  config: Config,
  opts: Parameters<typeof startServer>[1] & { pollMs?: number; log?: (line: string) => void; signal?: AbortSignal } = {},
): Promise<RunningServer | null> {
  const { pollMs = 10_000, log = stderrLogger.info, signal, ...startOpts } = opts;
  let told = false;
  for (;;) {
    if (signal?.aborted) return null;
    try {
      return await startServer(config, startOpts);
    } catch (e) {
      if (!(e instanceof RecoveryInProgress)) throw e;
      if (!told) log(`${e.message} The dashboard starts once it has finished.`);
      told = true;
    }
    try {
      await sleep(pollMs, undefined, signal ? { signal } : {});
    } catch {
      return null; // aborted
    }
  }
}

export async function startServer(
  config: Config,
  opts: {
    logger?: FastifyServerOptions['logger'];
    /** Runs pg_dump and pg_restore; tests replace it. Default: the client tools installed in this container. */
    tools?: PgTools;
    /** Measures the disk under the backup folder; tests replace it. Default: statfs. */
    statfs?: (path: string) => Promise<DiskSpace>;
  } = {},
): Promise<RunningServer> {
  const primary = config.pgEndpoints[config.pgPrimaryVersion]!;
  await waitForPostgres(primary, config.pgAdminUser, config.pgAdminPassword);
  await checkPrimaryVersion(config);
  await ensureMetaDatabase(primary, config.pgAdminUser, config.pgAdminPassword, config.metaDatabase);
  const meta: pg.Pool = createPool(primary, config.pgAdminUser, config.pgAdminPassword, config.metaDatabase);
  let vps: VpsSampler | undefined;
  let app: FastifyInstance | undefined;
  let projects: ProjectService | undefined;
  let runner: SqlRunner | undefined;
  let metrics: MetricsSampler | undefined;
  const connected: ConnectedServers = new ConnectedServers({ meta, config, pools: () => pools, busy: (name) => queue.busy(name) });
  const pools: AdminPools = new AdminPools(config, connected);
  // Stopped at shutdown: a running pg_dump or pg_restore is killed and no job starts after it.
  const tools = new StoppablePgTools(opts.tools ?? new LocalPgTools(config));
  const queue = new JobQueue({ connectPrimary: primaryClient(config), logger: stderrLogger });
  try {
    await runMigrations(meta, MIGRATIONS_DIR);
    await checkSecretKey(meta, config.secretKey);
    // A recovery stopped partway may have left projects without a role or database: restore-from-storage finishes it.
    await checkNoRecoveryInProgress(meta);
    await checkRemovedVersions(meta, config);
    const repo = new ProjectRepo(meta, config.secretKey);
    const hba = new HbaManager({
      store: config.hbaDir === null ? null : new FileHbaStore(config.hbaDir),
      pools,
      listInternetProjects: (m) => repo.internetProjects(m),
      logger: stderrLogger,
    });
    const registry = new ServerRegistry(meta, config, {
      onOnline: (m) => hba.ensureSynced(m).then(() => pools.prepare(m)),
      logger: stderrLogger, connected,
    });
    await registry.syncManaged();
    await connected.load();
    const settings = new SettingsRepo(meta);
    const backupSettings = new BackupSettings(meta, config.secretKey);
    const backupRepo = new BackupRepo(meta);
    const restoreJobs = new RestoreJobRepo(meta);
    // One folder for both services: backups are written there, and cloud backups are staged there to be restored.
    const local = new LocalStore(config.localBackupDir, opts.statfs ? { statfs: opts.statfs } : {});
    const backups = new BackupService({
      repo: backupRepo, projects: repo, settings: backupSettings, tools, queue, meta, config, registry, pools,
      logger: stderrLogger, local,
    });
    const adoption = new Adoption({ meta, repo, pools, connected, settings, backupSettings });
    projects = new ProjectService({
      repo, settings, pools, hba, meta, config, registry, logger: stderrLogger, backupSettings,
      backups: { service: backups, queue, repo: backupRepo }, adoption,
      replacing: async (id) => (await restoreJobs.listRunning()).some((j) => j.mode === 'replace' && j.targetProjectId === id),
    });
    await projects.recoverInterrupted().catch((e: unknown) => {
      stderrLogger.error(`Startup recovery of interrupted projects failed: ${reason(e)}`);
    });
    const synced = await Promise.allSettled(config.pgVersions.map((m) => hba.ensureSynced(m)));
    synced.forEach((r, i) => {
      if (r.status === 'rejected') {
        stderrLogger.error(`Could not sync pg_hba rules for Postgres ${config.pgVersions[i]}: ${reason(r.reason)}`);
      }
    });
    vps = new VpsSampler({ procRoot: config.procRoot, diskPath: config.diskPath });
    vps.start();
    const restores = new RestoreService({
      backups, repo: backupRepo, jobs: restoreJobs, projects, projectRepo: repo, tools, queue, pools, registry, settings,
      vps, meta, config, logger: stderrLogger, local,
    });
    // Before any job can be queued: what a restart cut short is marked failed and cleaned up.
    await backups.recoverInterrupted().catch((e: unknown) => {
      stderrLogger.error(`Startup recovery of interrupted backups failed: ${reason(e)}`);
    });
    await restores.recoverInterrupted().catch((e: unknown) => {
      stderrLogger.error(`Startup recovery of interrupted restores failed: ${reason(e)}`);
    });
    const scheduler = new BackupScheduler({
      backups, repo: backupRepo, runs: new NightlyRunRepo(meta), projects: repo, settings: backupSettings,
      restores: restoreJobs, logger: stderrLogger,
    });
    const sqlRunner = new SqlRunner({ config, pools });
    runner = sqlRunner;
    const sql = new SqlService({
      config, meta, projects, projectRepo: repo, runner: sqlRunner, backups: backupRepo, restores: restoreJobs,
      saved: new SavedQueryRepo(meta), history: new QueryHistoryRepo(meta), logger: stderrLogger, servers: pools,
    });
    const stats = new ProjectStats({ pools, registry, vps, backups: { repo: backupRepo, settings: backupSettings } });
    const samples = new SampleRepo(meta);
    const sampling = new MetricsSampler({ projects: repo, figures: (rows) => stats.figures(rows), samples, logger: stderrLogger });
    metrics = sampling;
    app = await buildApp({
      config, meta, admins: new AdminRepo(meta, config.secretKey), sessions: new SessionStore(meta),
      throttle: new LoginThrottle(), servers: registry, connected, adoption, vps,
      projects, settings, stats, monitoring: new MonitoringService({ meta, projects, stats, pools, samples }),
      backups: { service: backups, repo: backupRepo, queue, local },
      restores: { service: restores, jobs: restoreJobs },
      scheduler, backupSettings, sql,
      ...(opts.logger === undefined ? {} : { logger: opts.logger }),
    });
    await app.listen({ host: '0.0.0.0', port: config.httpPort });
    sampling.start();
    // Not awaited: catching up a missed nightly run can take a while, and the dashboard is up meanwhile.
    scheduler.start().catch((e: unknown) => stderrLogger.error(`The backup scheduler failed to start: ${reason(e)}`));
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : config.httpPort;
    const sampler = vps;
    const svc = projects;
    const server = app;
    return {
      app: server,
      url: `http://127.0.0.1:${port}`,
      close: async () => {
        // The scheduler stops arming runs; the queue drains, its running pg_dump or pg_restore killed; once the run
        // under way has wound down (its last steps use the pools), the rest closes.
        const schedulerStopped = scheduler.stop();
        restores.stopRepairs();
        tools.stop();
        await queue.shutdown();
        await schedulerStopped;
        sampler.stop();
        await sampling.stop();
        svc.close();
        await sqlRunner.stop();   // editor queries are cancelled, not left running against a closing pool
        await server.close();
        await pools.closeAll();
        await meta.end();
      },
    };
  } catch (err) {
    await runner?.stop().catch(() => {});
    tools.stop();
    await queue.shutdown().catch(() => {});
    vps?.stop();
    await metrics?.stop();
    projects?.close();
    await app?.close().catch(() => {});
    await pools.closeAll().catch(() => {});
    await meta.end().catch(() => {});
    throw err;
  }
}
