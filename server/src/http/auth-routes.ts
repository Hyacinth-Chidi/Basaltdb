import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { CsrfResponse, SessionInfo } from '@basalt/shared';
import { hashPassword, verifyPassword } from '../auth/passwords.js';
import { hashRecoveryCode } from '../auth/recovery-codes.js';
import { verifyTotp } from '../auth/totp.js';
import { audit } from '../audit/audit.js';
import { safeEqual } from '../crypto/tokens.js';
import type { RouteDeps } from './app.js';
import { clearSessionCookie, requireAdmin, setSessionCookie } from './security.js';

const loginBody = z.object({
  username: z.string().max(64), password: z.string().max(1024), code: z.string().max(64),
});

/** Verified when the username is wrong, so response time doesn't reveal which usernames exist. */
let dummyHash: Promise<string> | undefined;
const getDummyHash = (): Promise<string> => (dummyHash ??= hashPassword('basalt-dummy-password-for-timing'));

export function registerAuthRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { config, admins, sessions, meta, throttle } = deps;

  app.get('/api/auth/session', async (req): Promise<SessionInfo> => {
    const setupState = await admins.setupState();
    const session = req.session;
    const authenticated = session?.kind === 'admin';
    const username = authenticated ? ((await admins.get())?.username ?? null) : null;
    return { setupState, authenticated, username, csrfToken: session?.csrfToken ?? null };
  });

  app.post('/api/auth/login', async (req, reply): Promise<CsrfResponse | FastifyReply> => {
    const body = loginBody.parse(req.body);
    if ((await admins.setupState()) !== 'done') {
      return reply.code(409).send({ error: 'setup_needed', message: 'Finish setup first' });
    }
    const ip = req.ip;
    if (throttle.isBlocked(ip)) {
      return reply.code(429).send({ error: 'too_many_attempts', message: 'Too many attempts. Try again in a few minutes.' });
    }
    // Count the attempt before any await so concurrent bursts can't all pass the check; success refunds it via reset.
    throttle.recordFailure(ip);

    const admin = await admins.get();
    const userOk = admin !== null && safeEqual(body.username, admin.username);
    const passwordOk = await verifyPassword(userOk ? admin.passwordHash : await getDummyHash(), body.password);

    let method: 'totp' | 'recovery_code' | null = null;
    if (admin && userOk && passwordOk) {
      if (/^\d{6}$/.test(body.code)) {
        const r = await verifyTotp(admin.totpSecret, body.code, admin.totpLastStep, Math.floor(deps.clock() / 1000));
        // The atomic claim is the replay guard: a concurrent use of the same code loses here.
        if (r.ok && (await admins.claimTotpStep(r.timeStep))) method = 'totp';
      } else if (await admins.consumeRecoveryCode(hashRecoveryCode(body.code))) {
        method = 'recovery_code';
      }
    }

    if (method === null) {
      await audit(meta, { action: 'auth.login_failed', ip, detail: { username: body.username.slice(0, 64) } });
      return reply.code(401).send({ error: 'invalid_credentials', message: 'Wrong username, password or code.' });
    }

    throttle.reset(ip);
    if (req.sessionToken) await sessions.revoke(req.sessionToken); // no session fixation
    const { token, session } = await sessions.create('admin', { ip, userAgent: req.headers['user-agent'] ?? '' });
    setSessionCookie(reply, token, config.cookieSecure);
    await audit(meta, { action: 'auth.login', ip, detail: { method } });
    return { csrfToken: session.csrfToken };
  });

  app.post('/api/auth/logout', { preHandler: requireAdmin }, async (req, reply) => {
    await sessions.revoke(req.sessionToken!);
    clearSessionCookie(reply, config.cookieSecure);
    return reply.code(204).send();
  });

  app.post('/api/auth/logout-others', { preHandler: requireAdmin }, async (req): Promise<{ revoked: number }> => {
    const revoked = await sessions.revokeAllExcept(req.sessionToken!);
    await audit(meta, { action: 'auth.logout_others', ip: req.ip, detail: { revoked } });
    return { revoked };
  });
}
