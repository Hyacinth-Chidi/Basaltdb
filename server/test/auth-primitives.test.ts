import { describe, expect, it } from 'vitest';
import { generate } from 'otplib';
import { validateNewPassword, normalizeEmail, validateEmail, hashPassword, verifyPassword } from '../src/auth/passwords.js';
import { newTotpSecret, totpUri, verifyTotp } from '../src/auth/totp.js';
import { generateRecoveryCodes, normalizeRecoveryCode } from '../src/auth/recovery-codes.js';
import { LoginThrottle } from '../src/auth/throttle.js';

describe('auth primitives', () => {
  it('validates passwords by code points', () => {
    expect(validateNewPassword('short')).toMatch(/12/);
    expect(validateNewPassword('é'.repeat(11))).toMatch(/12/);
    expect(validateNewPassword('correct horse')).toBeNull();
    expect(validateNewPassword('a'.repeat(257))).toMatch(/256/);
    expect(validateNewPassword('😀'.repeat(256))).toBeNull();
  });
  it('validates emails', () => {
    for (const ok of ['you@example.com', 'first.last+db@mail.example.co.uk', 'ọ@example.com']) expect(validateEmail(ok)).toBeNull();
    for (const bad of ['', 'owner', 'a b@example.com', 'you@example', '@example.com', 'you@', 'you@example..com', 'a@b@example.com', `${'a'.repeat(250)}@example.com`]) {
      expect(validateEmail(bad), bad).toMatch(/you@example\.com/);
    }
  });
  it('compares emails without capitals or spaces around them', () => expect(normalizeEmail(' You@Example.com ')).toBe('you@example.com'));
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
  it('accepts the next step (phone clock fast), rejects two steps ahead, and still rejects replays', async () => {
    const secret = newTotpSecret(); const t = 1_800_000_000;
    const next = await generate({ secret, epoch: t + 30 }); const far = await generate({ secret, epoch: t + 60 });
    const r = await verifyTotp(secret, next, null, t);
    expect(r.ok).toBe(true);
    expect((await verifyTotp(secret, far, null, t)).ok).toBe(false);
    expect((await verifyTotp(secret, next, (r as { timeStep: number }).timeStep, t)).ok).toBe(false);
  });
  it('returns not-ok (does not throw) when the stored last step is ahead of the clock', async () => {
    const secret = newTotpSecret(); const t = 1_800_000_000;
    const code = await generate({ secret, epoch: t });
    const ahead = Math.floor(t / 30) + 5;
    expect(await verifyTotp(secret, code, ahead, t)).toEqual({ ok: false });
  });
  it('still throws on a corrupt secret instead of masking it', async () => {
    await expect(verifyTotp('', '123456', null, 1_800_000_000)).rejects.toThrow();
  });
  it('builds an otpauth URI with the issuer', () => expect(totpUri(newTotpSecret(), 'owner')).toMatch(/^otpauth:\/\/totp\/.*issuer=Basaltdb/));
  it('makes 10 unique well-formed recovery codes', () => { const c = generateRecoveryCodes(); expect(c).toHaveLength(10); expect(new Set(c).size).toBe(10); c.forEach(x => expect(x).toMatch(/^[a-hjkmnp-z2-9]{5}-[a-hjkmnp-z2-9]{5}$/)); });
  it('normalizes typed codes', () => { expect(normalizeRecoveryCode(' ABCDE FGHJK ')).toBe('abcde-fghjk'); });
  it('throttles per IP in a sliding window', () => {
    let t = 0; const th = new LoginThrottle({ now: () => t });
    for (let i = 0; i < 5; i++) th.recordFailure('1.1.1.1');
    expect(th.isBlocked('1.1.1.1')).toBe(true); expect(th.isBlocked('2.2.2.2')).toBe(false);
    t = 15 * 60_000 + 1; expect(th.isBlocked('1.1.1.1')).toBe(false);
    th.recordFailure('3.3.3.3'); th.reset('3.3.3.3'); expect(th.isBlocked('3.3.3.3')).toBe(false);
  });
});
