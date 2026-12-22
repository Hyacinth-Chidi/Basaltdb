import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyServerOptions } from 'fastify';
import type pg from 'pg';
import { AdminRepo } from './auth/admin-repo.js';
import { SessionStore } from './auth/sessions.js';
import { LoginThrottle } from './auth/throttle.js';
import type { Config } from './config.js';
import { createPool, ensureMetaDatabase, runMigrations, waitForPostgres } from './db/meta.js';
import { VpsSampler } from './health/vps.js';
import { HbaManager } from './hba/manager.js';
import { FileHbaStore } from './hba/store.js';
import { buildApp } from './http/app.js';
import { ProjectRepo } from './projects/repo.js';
import { ProjectService } from './projects/service.js';
import { ProjectStats } from './projects/stats.js';
import { AdminPools } from './servers/admin-pools.js';
import { ServerRegistry } from './servers/registry.js';
import { SettingsRepo } from './settings/settings-repo.js';
import { checkPrimaryVersion, checkRemovedVersions, checkSecretKey } from './startup/guards.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('./db/migrations', import.meta.url));

const stderrLogger = {
  info: (msg: string) => void process.stderr.write(`${msg}\n`),
  warn: (msg: string) => void process.stderr.write(`warn: ${msg}\n`),
  error: (msg: string) => void process.stderr.write(`error: ${msg}\n`),
};

export interface RunningServer { app: FastifyInstance; url: string; close(): Promise<void> }

export async function startServer(
  config: Config,
  opts: { logger?: FastifyServerOptions['logger'] } = {},
): Promise<RunningServer> {
  const primary = config.pgEndpoints[config.pgPrimaryVersion]!;
  await waitForPostgres(primary, config.pgAdminUser, config.pgAdminPassword);
  await checkPrimaryVersion(config);
  await ensureMetaDatabase(primary, config.pgAdminUser, config.pgAdminPassword, config.metaDatabase);
  const meta: pg.Pool = createPool(primary, config.pgAdminUser, config.pgAdminPassword, config.metaDatabase);
  let vps: VpsSampler | undefined;
  let app: FastifyInstance | undefined;
  let projects: ProjectService | undefined;
  const pools = new AdminPools(config);
  try {
    await runMigrations(meta, MIGRATIONS_DIR);
    await checkSecretKey(meta, config.secretKey);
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
      logger: stderrLogger,
    });
    await registry.syncManaged();
    const settings = new SettingsRepo(meta);
    projects = new ProjectService({ repo, settings, pools, hba, meta, config, registry, logger: stderrLogger });
    await projects.recoverInterrupted().catch((e: unknown) => {
      stderrLogger.error(`Startup recovery of interrupted projects failed: ${e instanceof Error ? e.message : String(e)}`);
    });
    const synced = await Promise.allSettled(config.pgVersions.map((m) => hba.ensureSynced(m)));
    synced.forEach((r, i) => {
      if (r.status === 'rejected') {
        stderrLogger.error(`Could not sync pg_hba rules for Postgres ${config.pgVersions[i]}: ${r.reason instanceof Error ? r.reason.message : String(r.reason)}`);
      }
    });
    vps = new VpsSampler({ procRoot: config.procRoot, diskPath: config.diskPath });
    vps.start();
    app = await buildApp({
      config, meta, admins: new AdminRepo(meta, config.secretKey), sessions: new SessionStore(meta),
      throttle: new LoginThrottle(), servers: registry, vps,
      projects, settings, stats: new ProjectStats({ pools, registry, vps }),
      ...(opts.logger === undefined ? {} : { logger: opts.logger }),
    });
    await app.listen({ host: '0.0.0.0', port: config.httpPort });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : config.httpPort;
    const sampler = vps;
    const svc = projects;
    const server = app;
    return {
      app: server,
      url: `http://127.0.0.1:${port}`,
      close: async () => {
        sampler.stop();
        svc.close();
        await server.close();
        await pools.closeAll();
        await meta.end();
      },
    };
  } catch (err) {
    vps?.stop();
    projects?.close();
    await app?.close().catch(() => {});
    await pools.closeAll().catch(() => {});
    await meta.end().catch(() => {});
    throw err;
  }
}
