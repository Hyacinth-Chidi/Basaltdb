import { describe, expect, it } from 'vitest';
import { generate } from 'otplib';
import { validateNewPassword, validateUsername, hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { newTotpSecret, totpUri, verifyTotp } from '../src/auth/totp.js';
import { generateRecoveryCodes, normalizeRecoveryCode, hashRecoveryCode } from '../src/auth/recovery-codes.js';
import { LoginThrottle } from '../src/auth/throttle.js';

describe('auth primitives', () => {
  it('validates passwords by code points', () => {
    expect(validateNewPassword('short')).toMatch(/12/);
    expect(validateNewPassword('é'.repeat(11))).toMatch(/12/);
    expect(validateNewPassword('correct horse')).toBeNull();
    expect(validateNewPassword('a'.repeat(257))).toMatch(/256/);
    expect(validateNewPassword('😀'.repeat(256))).toBeNull();
  });
  it('validates usernames', () => {
    expect(validateUsername('ab')).not.toBeNull();
    expect(validateUsername('owner.1')).toBeNull();
    expect(validateUsername('a b c')).not.toBeNull();
    expect(validateUsername('a'.repeat(33))).not.toBeNull();
  });
  it('hashes and verifies', async () => {
    const h = await hashPassword('correct horse');
    expect(h).toMatch(/^\$argon2id\$/);
    expect(await verifyPassword(h, 'correct horse')).toBe(true);
    expect(await verifyPassword(h, 'wrong horse!!')).toBe(false);
    expect(await verifyPassword('garbage', 'x')).toBe(false);
  });
  it('accepts current and previous step, rejects older and replays', async () => {
    const secret = newTotpSecret(); const t = 1_800_000_000;
    const now = await generate({ secret, epoch: t }); const prev = await generate({ secret, epoch: t - 30 }); const old = await generate({ secret, epoch: t - 90 });
    const r = await verifyTotp(secret, now, null, t); expect(r.ok).toBe(true);
    expect((await verifyTotp(secret, prev, null, t)).ok).toBe(true);
    expect((await verifyTotp(secret, old, null, t)).ok).toBe(false);
    expect((await verifyTotp(secret, now, (r as { timeStep: number }).timeStep, t)).ok).toBe(false); // replay
    expect((await verifyTotp(secret, '12345', null, t)).ok).toBe(false);
  });
  it('builds an otpauth URI with the issuer', () => expect(totpUri(newTotpSecret(), 'owner')).toMatch(/^otpauth:\/\/totp\/.*issuer=Basalt/));
  it('makes 10 unique well-formed recovery codes', () => { const c = generateRecoveryCodes(); expect(c).toHaveLength(10); expect(new Set(c).size).toBe(10); c.forEach(x => expect(x).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/)); });
  it('normalizes typed codes', () => { expect(normalizeRecoveryCode(' ABCDE FGHJK ')).toBe('abcde-fghjk'); expect(hashRecoveryCode('ABCDEFGHJK')).toBe(hashRecoveryCode('abcde-fghjk')); });
  it('throttles per IP in a sliding window', () => {
    let t = 0; const th = new LoginThrottle({ now: () => t });
    for (let i = 0; i < 5; i++) th.recordFailure('1.1.1.1');
    expect(th.isBlocked('1.1.1.1')).toBe(true); expect(th.isBlocked('2.2.2.2')).toBe(false);
    t = 15 * 60_000 + 1; expect(th.isBlocked('1.1.1.1')).toBe(false);
    th.recordFailure('3.3.3.3'); th.reset('3.3.3.3'); expect(th.isBlocked('3.3.3.3')).toBe(false);
  });
});
