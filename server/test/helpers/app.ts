import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type pg from 'pg';
import { AdminRepo } from '../../src/auth/admin-repo.js';
import { SessionStore } from '../../src/auth/sessions.js';
import { LoginThrottle } from '../../src/auth/throttle.js';
import type { Config } from '../../src/config.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../../src/db/meta.js';
import { HbaManager } from '../../src/hba/manager.js';
import { buildApp, type AppDeps } from '../../src/http/app.js';
import { ProjectRepo } from '../../src/projects/repo.js';
import { ProjectService } from '../../src/projects/service.js';
import { ProjectStats } from '../../src/projects/stats.js';
import { AdminPools } from '../../src/servers/admin-pools.js';
import { ServerRegistry } from '../../src/servers/registry.js';
import { SettingsRepo } from '../../src/settings/settings-repo.js';
import { startPg, type TestPg } from './pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../../src/db/migrations', import.meta.url));
const TEST_KEY = Buffer.alloc(32, 7);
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

export interface TestApp {
  app: FastifyInstance; deps: AppDeps; pg: TestPg; clock: TestClock;
  /** The real registry, project service and stats, wired to the test container as the managed server for version 18. */
  registry: ServerRegistry; projects: ProjectService;
  /** A fresh admin session (bypassing login), with the cookie and CSRF headers for requests. */
  adminSession(): Promise<AdminSession>;
  close(): Promise<void>;
}

/** Does not call ready(): tests add routes first, then `await app.ready()`. */
export async function makeTestApp(opts: { staticDir?: string; trustProxy?: boolean } = {}): Promise<TestApp> {
  const container = await startPg(18);
  let pool: pg.Pool | undefined;
  try {
    await ensureMetaDatabase(container.endpoint, container.user, container.password, 'basalt');
    pool = createPool(container.endpoint, container.user, container.password, 'basalt');
    await runMigrations(pool, MIGRATIONS_DIR);
    const config = testConfig(container, { staticDir: opts.staticDir ?? null, trustProxy: opts.trustProxy ?? false });
    // Frozen: a ticking clock could cross a 30 s TOTP boundary between code generation and verification.
    let t = Date.now();
    const clock: TestClock = { now: () => t, advance: (ms) => { t += ms; } };
    const sessions = new SessionStore(pool, () => new Date(clock.now()));
    const vps = { latest: () => ({ cpuPercent: null, memTotalBytes: null, memUsedBytes: null, diskTotalBytes: null, diskUsedBytes: null, sampledAt: new Date(0).toISOString() }) };
    const pools = new AdminPools(config);
    const repo = new ProjectRepo(pool, config.secretKey);
    const registry = new ServerRegistry(pool, config);
    await registry.syncManaged();
    const settings = new SettingsRepo(pool);
    const hba = new HbaManager({ store: null, pools, listInternetProjects: (m) => repo.internetProjects(m), logger: quiet });
    const projects = new ProjectService({ repo, settings, pools, hba, meta: pool, config, registry });
    const deps: AppDeps = {
      config, meta: pool, admins: new AdminRepo(pool, config.secretKey), sessions,
      throttle: new LoginThrottle(),
      servers: registry, vps, projects, settings,
      stats: new ProjectStats({ pools, registry, vps }),
      clock: () => clock.now(),
      logger: false,
    };
    const app = await buildApp(deps);
    const p = pool;
    return {
      app, deps, pg: container, clock, registry, projects,
      adminSession: async () => {
        const { token, session } = await sessions.create('admin', { ip: '127.0.0.1', userAgent: 'test' });
        const cookie = `basalt_session=${token}`;
        return { token, cookie, csrfToken: session.csrfToken, headers: { cookie, 'x-csrf-token': session.csrfToken } };
      },
      close: async () => { projects.close(); await app.close(); await pools.closeAll(); await p.end(); await container.stop(); },
    };
  } catch (e) {
    await pool?.end().catch(() => {});
    await container.stop().catch(() => {});
    throw e;
  }
}
