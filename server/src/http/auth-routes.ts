import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';
import type { LoginResponse, SessionInfo } from '@basalt/shared';
import { hashPassword, MAX_EMAIL_LENGTH, normalizeEmail, verifyPassword } from '../auth/passwords.js';
import { verifyTotp } from '../auth/totp.js';
import { audit } from '../audit/audit.js';
import { safeEqual } from '../crypto/tokens.js';
import type { RouteDeps } from './app.js';
import { clearSessionCookie, requireAdmin, setSessionCookie } from './security.js';

const loginBody = z.object({
  email: z.string().max(320), password: z.string().max(1024), code: z.string().max(64).optional(),
});

/** Verified when the email is wrong, so response time doesn't reveal which one is right. */
let dummyHash: Promise<string> | undefined;
const getDummyHash = (): Promise<string> => (dummyHash ??= hashPassword('basalt-dummy-password-for-timing'));

export function registerAuthRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { config, admins, sessions, meta, throttle } = deps;

  app.get('/api/auth/session', async (req): Promise<SessionInfo> => {
    const setupState = await admins.setupState();
    const session = req.session;
    const authenticated = session?.kind === 'admin';
    const admin = authenticated ? await admins.get() : null;
    return { setupState, authenticated, email: admin?.email ?? null, twoFactor: admin?.totpEnabled ?? false, csrfToken: session?.csrfToken ?? null };
  });

  app.post('/api/auth/login', async (req, reply): Promise<LoginResponse | FastifyReply> => {
    const body = loginBody.parse(req.body);
    const code = body.code?.trim() ?? '';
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
    const emailOk = admin !== null && safeEqual(normalizeEmail(body.email), normalizeEmail(admin.email));
    const passwordOk = await verifyPassword(emailOk ? admin.passwordHash : await getDummyHash(), body.password);

    let method: 'password' | 'totp' | 'recovery_code' | null = null;
    if (admin && emailOk && passwordOk) {
      if (!admin.totpEnabled) {
        method = 'password';
      } else if (code === '') {
        // Still counted by the throttle: only a full sign-in clears it, so knowing the password buys no extra guesses at the code.
        return { codeNeeded: true };
      } else if (/^\d{6}$/.test(code)) {
        const r = await verifyTotp(admin.totpSecret, code, admin.totpLastStep, Math.floor(deps.clock() / 1000));
        // The atomic claim is the replay guard: a concurrent use of the same code loses here.
        if (r.ok && (await admins.claimTotpStep(r.timeStep))) method = 'totp';
      } else if (await admins.consumeRecoveryCode(code)) {
        method = 'recovery_code';
      }
    }

    if (method === null) {
      await audit(meta, { action: 'auth.login_failed', ip, detail: { email: body.email.slice(0, MAX_EMAIL_LENGTH) } });
      return reply.code(401).send({
        error: 'invalid_credentials', message: code === '' ? 'Wrong email or password.' : 'Wrong email, password or code.',
      });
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
