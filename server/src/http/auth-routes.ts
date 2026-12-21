import type { FastifyInstance } from 'fastify';
import type { SessionInfo } from '@basalt/shared';
import type { RouteDeps } from './app.js';

export function registerAuthRoutes(app: FastifyInstance, deps: RouteDeps): void {
  app.get('/api/auth/session', async (req): Promise<SessionInfo> => {
    const setupState = await deps.admins.setupState();
    const session = req.session;
    const authenticated = session?.kind === 'admin';
    const username = authenticated ? ((await deps.admins.get())?.username ?? null) : null;
    return { setupState, authenticated, username, csrfToken: session?.csrfToken ?? null };
  });
}
