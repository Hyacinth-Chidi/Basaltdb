import type { FastifyInstance } from 'fastify';
import type { ServerView, VpsStats } from '@basalt/shared';
import type { RouteDeps } from './app.js';
import { requireAdmin } from './security.js';

export function registerServerRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/servers', { preHandler: requireAdmin }, async (): Promise<ServerView[]> => deps.servers.probeAll());
  app.get('/api/health/vps', { preHandler: requireAdmin }, async (): Promise<VpsStats> => deps.vps.latest());
}
