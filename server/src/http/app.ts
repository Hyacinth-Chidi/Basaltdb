import fastifyCookie from '@fastify/cookie';
import fastifyHelmet from '@fastify/helmet';
import fastifyStatic from '@fastify/static';
import Fastify, { type FastifyInstance, type FastifyServerOptions } from 'fastify';
import type pg from 'pg';
import { ZodError } from 'zod';
import type { ServerStatus, ServerView, VpsStats } from '@basalt/shared';
import type { AdminRepo } from '../auth/admin-repo.js';
import type { SessionStore } from '../auth/sessions.js';
import type { LoginThrottle } from '../auth/throttle.js';
import type { LocalStore } from '../backups/local-store.js';
import type { JobQueue } from '../backups/queue.js';
import type { BackupRepo, RestoreJobRepo } from '../backups/repo.js';
import type { RestoreService } from '../backups/restore.js';
import type { BackupScheduler } from '../backups/scheduler.js';
import type { BackupService } from '../backups/service.js';
import type { BackupSettings } from '../backups/settings.js';
import type { Config } from '../config.js';
import { safeEqual } from '../crypto/tokens.js';
import { AppError } from '../errors.js';
import type { MonitoringService } from '../monitoring/service.js';
import type { Adoption } from '../projects/adopt.js';
import type { ProjectService } from '../projects/service.js';
import type { ProjectStats } from '../projects/stats.js';
import type { ConnectedServers } from '../servers/connected.js';
import type { SettingsRepo } from '../settings/settings-repo.js';
import type { SqlService } from '../sql/service.js';
import { registerAccountRoutes } from './account-routes.js';
import { registerAuthRoutes } from './auth-routes.js';
import { registerBackupRoutes } from './backup-routes.js';
import { registerConnectedRoutes } from './connected-routes.js';
import { registerMonitoringRoutes } from './monitoring-routes.js';
import { registerProjectRoutes } from './project-routes.js';
import { ProxyTrust, type ProxyLookup } from './proxies.js';
import { SESSION_COOKIE, isSameOrigin } from './security.js';
import { registerServerRoutes } from './server-routes.js';
import { registerSettingsRoutes } from './settings-routes.js';
import { registerSetupRoutes } from './setup-routes.js';
import { registerSqlRoutes } from './sql-routes.js';

export interface ServerSource {
  probeAll(): Promise<ServerView[]>;
  listManaged(): Promise<Array<{ id: number; name: string; majorVersion: number; status: ServerStatus }>>;
}
export interface VpsSource { latest(): VpsStats }
/** AppDeps with the defaults resolved once, handed to route modules. */
export type RouteDeps = AppDeps & { clock: () => number };
export interface AppDeps {
  config: Config; meta: pg.Pool; admins: AdminRepo; sessions: SessionStore; throttle: LoginThrottle;
  servers: ServerSource; vps: VpsSource;
  /** The servers the owner connected, and the projects adopted from them. */
  connected: ConnectedServers; adoption: Adoption;
  projects: ProjectService; stats: ProjectStats; settings: SettingsRepo;
  /** The backup service and what the backup routes read beside it: the rows, the job queue and this VPS's folder. */
  backups: { service: BackupService; repo: BackupRepo; queue: JobQueue; local: LocalStore };
  restores: { service: RestoreService; jobs: RestoreJobRepo };
  scheduler: BackupScheduler; backupSettings: BackupSettings;
  sql: SqlService; monitoring: MonitoringService;
  /** Epoch milliseconds; routes use Math.floor(clock() / 1000) for TOTP. Defaults to Date.now. */
  clock?: () => number;
  logger?: FastifyServerOptions['logger'];
  /** Finds the proxies' addresses (config.trustProxy). Default: the system's resolver. */
  proxyLookup?: ProxyLookup;
}

const CSP_DIRECTIVES = {
  'default-src': ["'self'"],
  'img-src': ["'self'", 'data:'],
  'style-src': ["'self'", "'unsafe-inline'"],
  'script-src': ["'self'"],
  'font-src': ["'self'"],
  'connect-src': ["'self'"],
  'frame-ancestors': ["'none'"],
  'base-uri': ["'none'"],
  'form-action': ["'self'"],
};

// Fastify's numeric trustProxy fails closed (it cannot vouch for the immediate peer), so count hops by hand.
const trustOneHop = (_addr: string, hop: number): boolean => hop < 1;
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const CLIENT_ERROR_CODES: Record<number, string> = {
  400: 'bad_request', 401: 'unauthenticated', 403: 'forbidden', 404: 'not_found',
  413: 'payload_too_large', 415: 'unsupported_media_type', 429: 'rate_limited',
};
const isApiPath = (url: string): boolean => /^\/api(?:[/?]|$)/.test(url);

export async function buildApp(deps: AppDeps): Promise<FastifyInstance> {
  const { config } = deps;
  const routeDeps: RouteDeps = { ...deps, clock: deps.clock ?? Date.now };
  // Trust exactly one hop (Traefik, which drops a client-sent X-Forwarded-For and writes the real client IP); `true` would
  // believe the leftmost, client-controlled entry and let a spoofed header dodge the login throttle.
  const proxies = Array.isArray(config.trustProxy)
    ? new ProxyTrust(config.trustProxy, deps.proxyLookup ? { lookup: deps.proxyLookup } : {}) : null;
  const app = Fastify({
    trustProxy: proxies ? (addr, hop) => hop < 1 && proxies.has(addr) : config.trustProxy === true ? trustOneHop : false,
    logger: deps.logger ?? true,
  });
  // First of all hooks: from here on, req.ip is the visitor's.
  if (proxies) app.addHook('onRequest', async (req) => { await proxies.check(req.socket.remoteAddress); });

  await app.register(fastifyHelmet, {
    contentSecurityPolicy: { useDefaults: false, directives: CSP_DIRECTIVES },
  });
  await app.register(fastifyCookie);

  app.decorateRequest('session', null);
  app.decorateRequest('sessionToken', null);

  app.addHook('onRequest', async (req, reply) => {
    // Not keyed on the raw URL: the router matches the percent-decoded path, so every unsafe request is gated.
    const unsafe = !SAFE_METHODS.has(req.method);
    if (unsafe && !isSameOrigin(req.headers.origin, config.publicOrigin)) {
      return reply.code(403).send({ error: 'bad_origin', message: 'Cross-origin request refused' });
    }
    const token = req.cookies[SESSION_COOKIE] ?? null;
    req.sessionToken = token;
    // Background polling (the UI's timers) sends this header so it can't keep an idle session alive.
    const background = req.headers['x-basalt-background'] === '1';
    req.session = token ? await deps.sessions.get(token, { touch: !background }) : null;
    if (unsafe && req.session) {
      const header = req.headers['x-csrf-token'];
      if (typeof header !== 'string' || !safeEqual(header, req.session.csrfToken)) {
        return reply.code(403).send({ error: 'csrf', message: 'Missing or invalid CSRF token' });
      }
    }
  });

  // API responses (the recovery kit carries the master key) must never land in a disk cache.
  app.addHook('onSend', async (req, reply) => {
    if (isApiPath(req.url)) reply.header('cache-control', 'no-store');
  });

  // Before the routes: a route keeps the handler that is set when Fastify next loads (the `await` for static files below),
  // so one set after them would leave every route with Fastify's default, which drops our codes and shows raw messages.
  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    if (err instanceof AppError) {
      // Never the request body: it can hold passwords.
      if (err.status >= 500) req.log.error({ code: err.code, message: err.message, method: req.method, url: req.url }, 'request failed');
      return reply.code(err.status).send({ ...err.extra, error: err.code, message: err.message });
    }
    if (err instanceof ZodError) {
      return reply.code(400).send({ error: 'invalid_input', message: err.issues[0]?.message ?? 'Invalid input' });
    }
    const status = err.statusCode;
    if (status !== undefined && status >= 400 && status < 500) {
      return reply.code(status).send({ error: CLIENT_ERROR_CODES[status] ?? 'request_error', message: err.message });
    }
    req.log.error({ err: { name: err.name, message: err.message, stack: err.stack }, method: req.method, url: req.url }, 'unhandled error');
    return reply.code(500).send({ error: 'internal', message: 'Something went wrong' });
  });

  app.get('/api/healthz', async () => ({ ok: true }));
  registerAuthRoutes(app, routeDeps);
  registerSetupRoutes(app, routeDeps);
  registerServerRoutes(app, routeDeps);
  registerConnectedRoutes(app, routeDeps);
  registerProjectRoutes(app, routeDeps);
  registerBackupRoutes(app, routeDeps);
  registerSettingsRoutes(app, routeDeps);
  registerAccountRoutes(app, routeDeps);
  registerSqlRoutes(app, routeDeps);
  registerMonitoringRoutes(app, routeDeps);

  if (config.staticDir) {
    await app.register(fastifyStatic, { root: config.staticDir });
  }

  app.setNotFoundHandler((req, reply) => {
    if (config.staticDir && !isApiPath(req.url) && (req.method === 'GET' || req.method === 'HEAD')) {
      return reply.sendFile('index.html');
    }
    return reply.code(404).send({ error: 'not_found', message: 'Not found' });
  });

  return app;
}
