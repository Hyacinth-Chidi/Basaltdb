import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { RecoveryCodesResponse, TotpConfirmResponse, TotpEnrolment } from '@basalt/shared';
import { hashPassword, validateNewPassword, verifyPassword } from '../auth/passwords.js';
import { qrSvg } from '../auth/qr.js';
import { generateRecoveryCodes } from '../auth/recovery-codes.js';
import { newTotpSecret, totpUri, verifyTotp } from '../auth/totp.js';
import { audit } from '../audit/audit.js';
import type { RouteDeps } from './app.js';
import { requireAdmin } from './security.js';

const PENDING_MAX_AGE_MS = 10 * 60_000;
const reauthBody = z.object({ currentPassword: z.string().max(1024) });
const passwordBody = reauthBody.extend({ newPassword: z.string().max(1024) });
const confirmBody = z.object({ code: z.string().max(16) });

export function registerAccountRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { admins, sessions, meta, throttle } = deps;

  /**
   * Re-checks the current password against the shared login throttle. On failure it has already sent the error and
   * returns false (a boolean, not the reply: an awaited reply is thenable and would resolve to undefined).
   */
  async function reauth(req: FastifyRequest, reply: FastifyReply, currentPassword: string): Promise<boolean> {
    const ip = req.ip;
    if (throttle.isBlocked(ip)) {
      reply.code(429).send({ error: 'too_many_attempts', message: 'Too many attempts. Try again in a few minutes.' });
      return false;
    }
    // Count before any await so concurrent bursts can't all pass; success refunds via reset.
    throttle.recordFailure(ip);
    const admin = await admins.get();
    if (!admin || !(await verifyPassword(admin.passwordHash, currentPassword))) {
      reply.code(403).send({ error: 'wrong_password', message: 'That password isn’t right.' });
      return false;
    }
    throttle.reset(ip);
    return true;
  }

  app.post('/api/account/password', { preHandler: requireAdmin }, async (req, reply): Promise<FastifyReply> => {
    const body = passwordBody.parse(req.body);
    const invalid = validateNewPassword(body.newPassword);
    if (invalid) return reply.code(400).send({ error: 'invalid_input', message: invalid });
    if (!(await reauth(req, reply, body.currentPassword))) return reply;
    await admins.setPassword(await hashPassword(body.newPassword));
    const revoked = await sessions.revokeAllExcept(req.sessionToken!);
    await audit(meta, { action: 'account.password_changed', ip: req.ip, detail: { revokedSessions: revoked } });
    return reply.code(204).send();
  });

  app.post('/api/account/totp/start', { preHandler: requireAdmin }, async (req, reply): Promise<TotpEnrolment | FastifyReply> => {
    const body = reauthBody.parse(req.body);
    if (!(await reauth(req, reply, body.currentPassword))) return reply;
    const admin = await admins.get();
    const secret = newTotpSecret();
    await admins.setPendingTotp(secret, req.session!.idHash, new Date(deps.clock()));
    const uri = totpUri(secret, admin!.email);
    return { totpUri: uri, totpSecret: secret, qrSvg: await qrSvg(uri) };
  });

  /** Turns two-factor authentication on, with fresh recovery codes; or, when it is on already, replaces the authenticator. */
  app.post('/api/account/totp/confirm', { preHandler: requireAdmin }, async (req, reply): Promise<TotpConfirmResponse | FastifyReply> => {
    const { code } = confirmBody.parse(req.body);
    const noPending = (): FastifyReply =>
      reply.code(409).send({ error: 'no_pending_enrolment', message: 'Start 2FA pairing again.' });
    const ip = req.ip;
    if (throttle.isBlocked(ip)) {
      return reply.code(429).send({ error: 'too_many_attempts', message: 'Too many attempts. Try again in a few minutes.' });
    }
    const now = deps.clock();
    const cutoff = new Date(now - PENDING_MAX_AGE_MS);
    const pending = await admins.getPendingTotp();
    // Another session's enrolment (or none, or an expired one) is 409 and is left untouched.
    if (!pending || pending.sessionIdHash !== req.session!.idHash || pending.at <= cutoff) return noPending();
    // Count the guess before the await so concurrent bursts can't all pass; success refunds it.
    throttle.recordFailure(ip);
    const result = await verifyTotp(pending.secret, code, null, Math.floor(now / 1000));
    if (!result.ok) return reply.code(400).send({ error: 'invalid_code', message: 'That code is not valid' });
    const turnsOn = !(await admins.get())!.totpEnabled;
    const promoted = await admins.confirmPendingTotp({
      step: result.timeStep, sealedSecret: pending.sealed, sessionIdHash: pending.sessionIdHash, cutoff,
    });
    if (!promoted) return noPending();
    throttle.reset(ip);
    const recoveryCodes = turnsOn ? generateRecoveryCodes() : null;
    if (recoveryCodes) await admins.setRecoveryCodes(recoveryCodes);
    const revoked = await sessions.revokeAllExcept(req.sessionToken!);
    await audit(meta, { action: turnsOn ? 'account.totp_enabled' : 'account.totp_reenrolled', ip: req.ip, detail: { revokedSessions: revoked } });
    return { recoveryCodes };
  });

  app.post('/api/account/totp/disable', { preHandler: requireAdmin }, async (req, reply): Promise<FastifyReply> => {
    const body = reauthBody.parse(req.body);
    if (!(await reauth(req, reply, body.currentPassword))) return reply;
    await admins.disableTotp();
    await audit(meta, { action: 'account.totp_disabled', ip: req.ip });
    return reply.code(204).send();
  });

  app.post('/api/account/recovery-codes', { preHandler: requireAdmin }, async (req, reply): Promise<RecoveryCodesResponse | FastifyReply> => {
    const body = reauthBody.parse(req.body);
    if (!(await reauth(req, reply, body.currentPassword))) return reply;
    if (!(await admins.get())!.totpEnabled) {
      return reply.code(409).send({ error: 'two_factor_off', message: 'Turn on two-factor authentication first.' });
    }
    const recoveryCodes = generateRecoveryCodes();
    await admins.setRecoveryCodes(recoveryCodes);
    await audit(meta, { action: 'account.recovery_codes_regenerated', ip: req.ip });
    return { recoveryCodes };
  });
}
