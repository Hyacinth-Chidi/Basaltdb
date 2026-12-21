import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import QRCode from 'qrcode';
import { z } from 'zod';
import type { CsrfResponse, RecoveryKit, SetupStartResponse, SetupVerifyResponse } from '@basalt/shared';
import { SetupAlreadyDoneError } from '../auth/admin-repo.js';
import { hashPassword, validateNewPassword, validateUsername } from '../auth/passwords.js';
import { generateRecoveryCodes, hashRecoveryCode } from '../auth/recovery-codes.js';
import { newTotpSecret, totpUri, verifyTotp } from '../auth/totp.js';
import { audit } from '../audit/audit.js';
import { safeEqual } from '../crypto/tokens.js';
import type { RouteDeps } from './app.js';
import { requireSetupSession, setSessionCookie } from './security.js';

const startBody = z.object({ setupToken: z.string().max(256), username: z.string().max(64), password: z.string().max(1024) });
const verifyBody = z.object({ code: z.string().max(16) });
const finishBody = z.object({ savedRecoveryKit: z.unknown().optional() });

const setupDone = (reply: FastifyReply): FastifyReply =>
  reply.code(409).send({ error: 'setup_done', message: 'Setup is already complete' });
const codesFirst = (reply: FastifyReply): FastifyReply =>
  reply.code(409).send({ error: 'codes_first', message: 'Verify your authenticator code first' });

export function registerSetupRoutes(app: FastifyInstance, deps: RouteDeps): void {
  const { config, admins, sessions, meta } = deps;

  // Runs before the session check, so a finished install answers 409 even to unauthenticated callers.
  const setupOpen = async (_req: FastifyRequest, reply: FastifyReply): Promise<FastifyReply | undefined> => {
    if ((await admins.setupState()) === 'done') return setupDone(reply);
    return undefined;
  };
  const guarded = [setupOpen, requireSetupSession];

  app.post('/api/setup/start', { preHandler: setupOpen }, async (req, reply): Promise<SetupStartResponse | FastifyReply> => {
    const body = startBody.parse(req.body);
    if (!safeEqual(body.setupToken, config.setupToken)) {
      return reply.code(403).send({ error: 'setup_token', message: 'Setup token is incorrect' });
    }
    const invalid = validateUsername(body.username) ?? validateNewPassword(body.password);
    if (invalid) return reply.code(400).send({ error: 'invalid_input', message: invalid });

    const secret = newTotpSecret();
    let token = '';
    try {
      // One transaction: the upsert's row lock serialises concurrent starts, so exactly one setup session survives.
      await admins.startSetup(body.username, await hashPassword(body.password), secret, async (client) => {
        ({ token } = await sessions.replaceAllWithin(client, 'setup', { ip: req.ip, userAgent: req.headers['user-agent'] ?? '' }));
      });
    } catch (e) {
      if (e instanceof SetupAlreadyDoneError) return setupDone(reply);
      throw e;
    }
    setSessionCookie(reply, token, config.cookieSecure);
    const uri = totpUri(secret, body.username);
    return { totpUri: uri, totpSecret: secret, qrSvg: await QRCode.toString(uri, { type: 'svg', margin: 1 }) };
  });

  app.post('/api/setup/verify-totp', { preHandler: guarded }, async (req, reply): Promise<SetupVerifyResponse | FastifyReply> => {
    const { code } = verifyBody.parse(req.body);
    const admin = await admins.get();
    if (!admin) return reply.code(409).send({ error: 'setup_restart', message: 'Start setup again' });
    const result = await verifyTotp(admin.totpSecret, code, admin.totpLastStep, Math.floor(deps.clock() / 1000));
    if (!result.ok) return reply.code(400).send({ error: 'invalid_code', message: 'That code is not valid' });
    // Atomically spend the step: no replay at login, and concurrent verifies can't both mint recovery codes.
    if (!(await admins.claimTotpStep(result.timeStep))) {
      return reply.code(400).send({ error: 'invalid_code', message: 'That code is not valid' });
    }
    const recoveryCodes = generateRecoveryCodes();
    await admins.setRecoveryCodes(recoveryCodes.map(hashRecoveryCode));
    return { recoveryCodes };
  });

  app.get('/api/setup/recovery-kit', { preHandler: guarded }, async (_req, reply): Promise<RecoveryKit | FastifyReply> => {
    if (!(await admins.hasRecoveryCodes())) return codesFirst(reply);
    return { secretKey: config.secretKey.toString('base64'), generatedFor: config.publicOrigin };
  });

  app.post('/api/setup/finish', { preHandler: guarded }, async (req, reply): Promise<CsrfResponse | FastifyReply> => {
    const { savedRecoveryKit } = finishBody.parse(req.body);
    if (savedRecoveryKit !== true) {
      return reply.code(400).send({ error: 'confirm_kit', message: 'Confirm that you saved the recovery kit' });
    }
    if (!(await admins.hasRecoveryCodes())) return codesFirst(reply);
    await admins.completeSetup();
    await sessions.promote(req.sessionToken!);
    await audit(meta, { action: 'setup.completed', ip: req.ip });
    return { csrfToken: req.session!.csrfToken };
  });
}
