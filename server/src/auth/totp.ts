import { generateSecret, generateURI, verify } from 'otplib';
import { APP_NAME } from '../brand.js';

export function newTotpSecret(): string {
  return generateSecret();
}

export function totpUri(secret: string, username: string): string {
  return generateURI({ issuer: APP_NAME, label: username, secret });
}

export type TotpResult = { ok: true; timeStep: number } | { ok: false };

const PERIOD_SEC = 30;

/**
 * Accepts the previous, current or next 30 s step (a phone clock a few seconds fast or slow); rejects any step
 * <= afterTimeStep (replay). A stored afterTimeStep beyond the window (the server clock stepped backward) accepts
 * nothing: otplib would throw AfterTimeStepRangeExceededError, so that case is answered here as not-ok.
 */
export async function verifyTotp(
  secret: string,
  code: string,
  afterTimeStep: number | null,
  epochSec: number = Math.floor(Date.now() / 1000),
): Promise<TotpResult> {
  if (!/^\d{6}$/.test(code)) return { ok: false };
  const newestAcceptableStep = Math.floor(epochSec / PERIOD_SEC) + 1;
  if (afterTimeStep !== null && afterTimeStep >= newestAcceptableStep) return { ok: false };
  const result = await verify({
    secret,
    token: code,
    epoch: epochSec,
    epochTolerance: [PERIOD_SEC, PERIOD_SEC],
    ...(afterTimeStep === null ? {} : { afterTimeStep }),
  });
  // The functional API's result type is a TOTP|HOTP union; only TOTP carries timeStep.
  return result.valid && 'timeStep' in result ? { ok: true, timeStep: result.timeStep } : { ok: false };
}
