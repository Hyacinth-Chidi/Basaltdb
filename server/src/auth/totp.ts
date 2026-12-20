import { generateSecret, generateURI, verify } from 'otplib';
import { APP_NAME } from '../brand.js';

export function newTotpSecret(): string {
  return generateSecret();
}

export function totpUri(secret: string, username: string): string {
  return generateURI({ issuer: APP_NAME, label: username, secret });
}

export type TotpResult = { ok: true; timeStep: number } | { ok: false };

/** Accepts the current or previous 30 s step; rejects any step <= afterTimeStep (replay). */
export async function verifyTotp(
  secret: string,
  code: string,
  afterTimeStep: number | null,
  epochSec: number = Math.floor(Date.now() / 1000),
): Promise<TotpResult> {
  if (!/^\d{6}$/.test(code)) return { ok: false };
  const result = await verify({
    secret,
    token: code,
    epoch: epochSec,
    epochTolerance: [30, 0],
    ...(afterTimeStep === null ? {} : { afterTimeStep }),
  });
  // The functional API's result type is a TOTP|HOTP union; only TOTP carries timeStep.
  return result.valid && 'timeStep' in result ? { ok: true, timeStep: result.timeStep } : { ok: false };
}
