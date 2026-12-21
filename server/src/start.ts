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
import { AdminPools } from './servers/admin-pools.js';
import { ServerRegistry } from './servers/registry.js';
import { checkPrimaryVersion, checkSecretKey } from './startup/guards.js';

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
  const pools = new AdminPools(config);
  try {
    await runMigrations(meta, MIGRATIONS_DIR);
    await checkSecretKey(meta, config.secretKey);
    const hba = new HbaManager({
      store: config.hbaDir === null ? null : new FileHbaStore(config.hbaDir),
      pools,
      // Task 6 replaces this placeholder with the repo's list of projects that allow internet access.
      listInternetProjects: async () => [],
      logger: stderrLogger,
    });
    const registry = new ServerRegistry(meta, config, {
      onOnline: (m) => hba.ensureSynced(m).then(() => pools.prepare(m)),
      logger: stderrLogger,
    });
    await registry.syncManaged();
    vps = new VpsSampler({ procRoot: config.procRoot, diskPath: config.diskPath });
    vps.start();
    app = await buildApp({
      config, meta, admins: new AdminRepo(meta, config.secretKey), sessions: new SessionStore(meta),
      throttle: new LoginThrottle(), servers: registry, vps,
      ...(opts.logger === undefined ? {} : { logger: opts.logger }),
    });
    await app.listen({ host: '0.0.0.0', port: config.httpPort });
    const address = app.server.address();
    const port = typeof address === 'object' && address ? address.port : config.httpPort;
    const sampler = vps;
    const server = app;
    return {
      app: server,
      url: `http://127.0.0.1:${port}`,
      close: async () => {
        sampler.stop();
        await server.close();
        await pools.closeAll();
        await meta.end();
      },
    };
  } catch (err) {
    vps?.stop();
    await app?.close().catch(() => {});
    await pools.closeAll().catch(() => {});
    await meta.end().catch(() => {});
    throw err;
  }
}
