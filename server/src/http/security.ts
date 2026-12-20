import type { FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import type { Session } from '../auth/sessions.js';

export const SESSION_COOKIE = 'basalt_session';
const COOKIE_MAX_AGE_SECONDS = 7 * 24 * 3600;

declare module 'fastify' {
  interface FastifyRequest {
    session: Session | null;
    sessionToken: string | null;
  }
}

/** Requests without an Origin header (curl, server-to-server) are not browser CSRF vectors. */
export function isSameOrigin(origin: string | undefined, publicOrigin: string): boolean {
  if (origin === undefined) return true;
  return origin === publicOrigin;
}

export function setSessionCookie(reply: FastifyReply, token: string, secure: boolean): void {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true, sameSite: 'lax', path: '/', secure, maxAge: COOKIE_MAX_AGE_SECONDS,
  });
}

export function clearSessionCookie(reply: FastifyReply, secure: boolean): void {
  reply.clearCookie(SESSION_COOKIE, { httpOnly: true, sameSite: 'lax', path: '/', secure });
}

function unauthenticated(reply: FastifyReply): FastifyReply {
  return reply.code(401).send({ error: 'unauthenticated', message: 'Sign in to continue' });
}

export const requireAdmin: preHandlerHookHandler = async (req: FastifyRequest, reply: FastifyReply) => {
  if (req.session?.kind !== 'admin') return unauthenticated(reply);
};

export const requireSetupSession: preHandlerHookHandler = async (req: FastifyRequest, reply: FastifyReply) => {
  if (req.session?.kind !== 'setup') return unauthenticated(reply);
};
