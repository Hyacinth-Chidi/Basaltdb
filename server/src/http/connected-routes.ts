import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { AdoptableDatabases, ConnectServerResponse, ServerTestResult } from '@basalt/shared';
import { AppError } from '../errors.js';
import { changeSchema, connectSchema } from '../servers/connected.js';
import type { RouteDeps } from './app.js';
import { requireAdmin } from './security.js';

const serverId = z.object({ id: z.coerce.number().int().positive() });
const projectName = z.object({ name: z.string() });
const testBody = connectSchema.omit({ name: true });
const adoptBody = z.object({ dbName: z.string().min(1).max(63), name: z.string().max(100), roleName: z.string().min(1).max(63) });
const passwordBody = z.object({ password: z.string().min(1, 'Enter the password.').max(1000) });

/** Servers the owner already runs: connect, look inside, adopt databases, and enter a password Basalt never knew. */
export function registerConnectedRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { connected, adoption, projects } = deps;
  const guard = { preHandler: requireAdmin };

  app.post('/api/servers/test', guard, async (req): Promise<ServerTestResult> => {
    const body = testBody.parse(req.body);
    try {
      const f = await connected.test(body);
      return { ok: true, message: `Connected: Postgres ${f.versionString}.`, majorVersion: f.majorVersion };
    } catch (e) {
      if (e instanceof AppError) return { ok: false, message: e.message, majorVersion: null };
      throw e;
    }
  });

  app.post('/api/servers', guard, async (req, reply): Promise<ConnectServerResponse> => {
    const id = await connected.connect(connectSchema.parse(req.body), { ip: req.ip });
    reply.code(201);
    return { id };
  });

  app.patch('/api/servers/:id', guard, async (req, reply) => {
    await connected.change(serverId.parse(req.params).id, changeSchema.parse(req.body), { ip: req.ip });
    return reply.code(204).send();
  });

  app.delete('/api/servers/:id', guard, async (req, reply) => {
    await connected.disconnect(serverId.parse(req.params).id, { ip: req.ip });
    return reply.code(204).send();
  });

  app.get('/api/servers/:id/databases', guard, async (req): Promise<AdoptableDatabases> => adoption.list(serverId.parse(req.params).id));

  app.post('/api/servers/:id/adopt', guard, async (req, reply) => {
    const row = await adoption.adopt(serverId.parse(req.params).id, adoptBody.parse(req.body), { ip: req.ip });
    return reply.code(201).send({ name: row.name });
  });

  app.post('/api/projects/:name/password', guard, async (req, reply) => {
    const project = await projects.getReady(projectName.parse(req.params).name);
    await adoption.enterPassword(project, passwordBody.parse(req.body).password, { ip: req.ip });
    return reply.code(204).send();
  });
}
