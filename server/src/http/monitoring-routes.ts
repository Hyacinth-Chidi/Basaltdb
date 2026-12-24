import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { ProjectMonitoring, RunningQuery } from '@basalt/shared';
import type { RouteDeps } from './app.js';
import { requireAdmin } from './security.js';

const params = z.object({ name: z.string() });
const cancelBody = z.object({ pid: z.number().int().positive(), startedAt: z.string().regex(/^\d{1,12}(\.\d{1,9})?$/, 'Not a query start.') });

export function registerMonitoringRoutes(app: FastifyInstance, { monitoring }: RouteDeps): void {
  const guard = { preHandler: requireAdmin };

  app.get('/api/projects/:name/monitoring', guard, async (req): Promise<ProjectMonitoring> => monitoring.overview(params.parse(req.params).name));

  app.get('/api/projects/:name/queries', guard, async (req): Promise<RunningQuery[]> => monitoring.running(params.parse(req.params).name));

  app.post('/api/projects/:name/queries/cancel', guard, async (req, reply) => {
    await monitoring.cancel(params.parse(req.params).name, cancelBody.parse(req.body), { ip: req.ip });
    return reply.code(204).send();
  });
}
