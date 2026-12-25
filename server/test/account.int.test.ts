import { generate } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cookieFrom, makeTestApp } from './helpers/app.js';

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;
const PW = 'correct horse battery';
const NEW_PW = 'a brand new passphrase';
let t: TestApp;
let secret: string;
let codes: string[];

/** First-run setup through the API (consumes the current TOTP step). */
async function completeSetup(a: TestApp): Promise<{ secret: string; codes: string[] }> {
  const s = await a.app.inject({
    method: 'POST', url: '/api/setup/start',
    payload: { setupToken: a.deps.config.setupToken, email: 'owner@example.com', password: PW },
  });
  const cookie = cookieFrom(s);
  const info = (await a.app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie } })).json();
  const h = { cookie, 'x-csrf-token': info.csrfToken };
  const totpSecret = s.json().totpSecret as string;
  const code = await generate({ secret: totpSecret, epoch: Math.floor(a.clock.now() / 1000) });
  const v = await a.app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: h, payload: { code } });
  await a.app.inject({ method: 'POST', url: '/api/setup/finish', headers: h });
  return { secret: totpSecret, codes: v.json().recoveryCodes };
}

const post = (url: string, headers: Record<string, string>, payload: unknown, ip = '9.9.9.9') =>
  t.app.inject({ method: 'POST', url, headers, payload: payload as object, remoteAddress: ip });
const login = (code: string, password = PW, ip = '8.8.8.8') =>
  t.app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: ip, payload: { email: 'owner@example.com', password, code } });
const codeFor = async (s: string) => { t.clock.advance(30_000); return generate({ secret: s, epoch: Math.floor(t.clock.now() / 1000) }); };
const sessionOk = async (h: Record<string, string>) =>
  (await t.app.inject({ method: 'GET', url: '/api/auth/session', headers: h })).json().authenticated as boolean;

beforeAll(async () => {
  t = await makeTestApp();
  await t.app.ready();
  ({ secret, codes } = await completeSetup(t));
}, 180_000);
afterAll(async () => { await t?.close(); });

describe('account', () => {
  it('refuses a short new password', async () => {
    const a = await t.adminSession();
    const r = await post('/api/account/password', a.headers, { currentPassword: PW, newPassword: 'short' });
    expect(r.statusCode).toBe(400);
    expect(r.json()).toEqual({ error: 'invalid_input', message: 'Password must be at least 12 characters.' });
  });

  it('wrong current password is 403 and the sixth try is 429', async () => {
    const a = await t.adminSession();
    const ip = '5.5.5.5';
    for (let i = 0; i < 5; i++) {
      const r = await post('/api/account/password', a.headers, { currentPassword: 'nope nope nope nope', newPassword: NEW_PW }, ip);
      expect(r.statusCode).toBe(403);
      expect(r.json()).toEqual({ error: 'wrong_password', message: 'That password isn’t right.' });
    }
    const sixth = await post('/api/account/password', a.headers, { currentPassword: PW, newPassword: NEW_PW }, ip);
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().error).toBe('too_many_attempts');
  });

  it('changes the password, keeps this session and ends the others', async () => {
    const a = await t.adminSession();
    const other = await t.adminSession();
    const r = await post('/api/account/password', a.headers, { currentPassword: PW, newPassword: NEW_PW });
    expect(r.statusCode).toBe(204);
    expect(await sessionOk(a.headers)).toBe(true);
    expect(await sessionOk(other.headers)).toBe(false);
    expect((await login(await codeFor(secret), PW)).statusCode).toBe(401);
    expect((await login(await codeFor(secret), NEW_PW)).statusCode).toBe(200);
    // restore so later tests keep using PW
    const back = await post('/api/account/password', a.headers, { currentPassword: NEW_PW, newPassword: PW });
    expect(back.statusCode).toBe(204);
  });

  it('re-pairs 2FA: the old secret stops working at login and the new one works', async () => {
    const a = await t.adminSession();
    const other = await t.adminSession();
    const start = await post('/api/account/totp/start', a.headers, { currentPassword: PW });
    expect(start.statusCode).toBe(200);
    const { totpUri, totpSecret, qrSvg } = start.json();
    expect(totpUri).toContain(totpSecret);
    expect(qrSvg).toContain('<svg');
    // Pending only: the old secret still logs in.
    expect((await login(await codeFor(secret))).statusCode).toBe(200);

    const bad = await post('/api/account/totp/confirm', a.headers, { code: '000000' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toBe('invalid_code');

    const code = await codeFor(totpSecret);
    const ok = await post('/api/account/totp/confirm', a.headers, { code });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ recoveryCodes: null }); // the codes it has stay
    expect(await sessionOk(a.headers)).toBe(true);
    expect(await sessionOk(other.headers)).toBe(false);

    // A second confirm has nothing pending.
    const again = await post('/api/account/totp/confirm', a.headers, { code: await codeFor(totpSecret) });
    expect(again.statusCode).toBe(409);
    expect(again.json().error).toBe('no_pending_enrolment');

    expect((await login(await codeFor(secret))).statusCode).toBe(401);
    expect((await login(await codeFor(totpSecret))).statusCode).toBe(200);
    secret = totpSecret;
  });

  it('confirm after 10 minutes is no_pending_enrolment', async () => {
    const a = await t.adminSession();
    const start = await post('/api/account/totp/start', a.headers, { currentPassword: PW });
    const { totpSecret } = start.json();
    t.clock.advance(10 * 60_000 + 1000);
    const code = await generate({ secret: totpSecret, epoch: Math.floor(t.clock.now() / 1000) });
    const r = await post('/api/account/totp/confirm', a.headers, { code });
    expect(r.statusCode).toBe(409);
    expect(r.json().error).toBe('no_pending_enrolment');
    // The live secret is untouched.
    expect((await login(await codeFor(secret))).statusCode).toBe(200);
  });

  it('confirm at 9 minutes works; one at 10 minutes and 1 second is no_pending_enrolment', async () => {
    const a = await t.adminSession();
    const first = (await post('/api/account/totp/start', a.headers, { currentPassword: PW })).json().totpSecret as string;
    t.clock.advance(9 * 60_000);
    const ok = await post('/api/account/totp/confirm', a.headers, { code: await generate({ secret: first, epoch: Math.floor(t.clock.now() / 1000) }) });
    expect(ok.statusCode).toBe(200);
    secret = first;

    const second = (await post('/api/account/totp/start', a.headers, { currentPassword: PW })).json().totpSecret as string;
    t.clock.advance(10 * 60_000 + 1000);
    const late = await post('/api/account/totp/confirm', a.headers, { code: await generate({ secret: second, epoch: Math.floor(t.clock.now() / 1000) }) });
    expect(late.statusCode).toBe(409);
    expect(late.json().error).toBe('no_pending_enrolment');
  });

  it('confirm from another session is 409 and leaves the enrolment for the owner session', async () => {
    const a = await t.adminSession();
    const other = await t.adminSession();
    const pending = (await post('/api/account/totp/start', a.headers, { currentPassword: PW })).json().totpSecret as string;
    const code = await codeFor(pending);
    const stolen = await post('/api/account/totp/confirm', other.headers, { code });
    expect(stolen.statusCode).toBe(409);
    expect(stolen.json().error).toBe('no_pending_enrolment');
    expect((await post('/api/account/totp/confirm', a.headers, { code })).statusCode).toBe(200);
    secret = pending;
  });

  it('wrong confirm codes are throttled: five are 400, the sixth is 429', async () => {
    const a = await t.adminSession();
    const pending = (await post('/api/account/totp/start', a.headers, { currentPassword: PW })).json().totpSecret as string;
    const ip = '4.4.4.4';
    for (let i = 0; i < 5; i++) {
      const r = await post('/api/account/totp/confirm', a.headers, { code: '000000' }, ip);
      expect(r.statusCode).toBe(400);
      expect(r.json().error).toBe('invalid_code');
    }
    const sixth = await post('/api/account/totp/confirm', a.headers, { code: await codeFor(pending) }, ip);
    expect(sixth.statusCode).toBe(429);
    expect(sixth.json().error).toBe('too_many_attempts');
    // Clean up: confirm from another IP so the live secret is known again.
    expect((await post('/api/account/totp/confirm', a.headers, { code: await codeFor(pending) })).statusCode).toBe(200);
    secret = pending;
  });

  it('a start landing after the code was made does not promote the new secret', async () => {
    const a = await t.adminSession();
    const s1 = (await post('/api/account/totp/start', a.headers, { currentPassword: PW })).json().totpSecret as string;
    const code1 = await codeFor(s1);
    const sealed1 = (await t.deps.admins.getPendingTotp())!;
    await post('/api/account/totp/start', a.headers, { currentPassword: PW }); // S2 overwrites S1
    const r = await post('/api/account/totp/confirm', a.headers, { code: code1 });
    expect(r.statusCode).toBe(400);
    expect((await login(await codeFor(secret))).statusCode).toBe(200); // the live secret is unchanged
    // The repo itself refuses a confirm meant for the overwritten secret (the true read/update race).
    const cur = (await t.deps.admins.getPendingTotp())!;
    const staleOk = await t.deps.admins.confirmPendingTotp({
      step: 1, sealedSecret: sealed1.sealed, sessionIdHash: cur.sessionIdHash, cutoff: new Date(t.clock.now() - 600_000),
    });
    expect(staleOk).toBe(false);
  });

  it('regenerates 10 codes, old codes stop working, a new one logs in once', async () => {
    const a = await t.adminSession();
    const r = await post('/api/account/recovery-codes', a.headers, { currentPassword: PW });
    expect(r.statusCode).toBe(200);
    const fresh = r.json().recoveryCodes as string[];
    expect(fresh).toHaveLength(10);
    expect((await login(codes[0]!)).statusCode).toBe(401);
    expect((await login(fresh[0]!)).statusCode).toBe(200);
    expect((await login(fresh[0]!)).statusCode).toBe(401);
    codes = fresh;
  });

  it('turns 2FA off with the password, and on again with new recovery codes', async () => {
    const a = await t.adminSession();
    const info = async () => (await t.app.inject({ method: 'GET', url: '/api/auth/session', headers: a.headers })).json();
    const passwordOnly = () => t.app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: '1.1.1.1', payload: { email: 'owner@example.com', password: PW } });
    expect((await info()).twoFactor).toBe(true);
    expect((await post('/api/account/totp/disable', a.headers, { currentPassword: 'nope nope nope nope' }, '1.1.1.2')).json().error).toBe('wrong_password');
    expect((await passwordOnly()).json()).toEqual({ codeNeeded: true });

    // A pairing under way doesn't outlive it.
    await post('/api/account/totp/start', a.headers, { currentPassword: PW });
    expect((await post('/api/account/totp/disable', a.headers, { currentPassword: PW })).statusCode).toBe(204);
    expect(await t.deps.admins.getPendingTotp()).toBeNull();
    expect((await info()).twoFactor).toBe(false);
    expect((await passwordOnly()).json().csrfToken).toEqual(expect.any(String));
    expect((await t.deps.meta.query('select 1 from recovery_code')).rowCount).toBe(0);
    expect((await post('/api/account/recovery-codes', a.headers, { currentPassword: PW })).json().error).toBe('two_factor_off');

    const { totpSecret } = (await post('/api/account/totp/start', a.headers, { currentPassword: PW })).json();
    expect((await passwordOnly()).json().csrfToken).toEqual(expect.any(String)); // not on until it is confirmed
    const on = await post('/api/account/totp/confirm', a.headers, { code: await codeFor(totpSecret) });
    expect(on.statusCode).toBe(200);
    expect(on.json().recoveryCodes).toHaveLength(10);
    expect((await info()).twoFactor).toBe(true);
    expect((await passwordOnly()).json()).toEqual({ codeNeeded: true });
    expect((await login(on.json().recoveryCodes[0], PW, '1.1.1.3')).statusCode).toBe(200);
    expect((await login(await codeFor(secret), PW, '1.1.1.3')).statusCode).toBe(401); // the old authenticator
    expect((await login(await codeFor(totpSecret), PW, '1.1.1.3')).statusCode).toBe(200);
    secret = totpSecret;
    codes = on.json().recoveryCodes;
  });

  it('audit rows carry no codes or secrets', async () => {
    const rows = (await t.deps.meta.query<{ action: string; detail: unknown }>(
      "select action, detail from audit_log where action like 'account.%'")).rows;
    expect(new Set(rows.map((r) => r.action))).toEqual(new Set([
      'account.password_changed', 'account.totp_reenrolled', 'account.recovery_codes_regenerated', 'account.totp_disabled', 'account.totp_enabled',
    ]));
    const blob = JSON.stringify(rows);
    for (const secretish of [PW, NEW_PW, secret, ...codes, 'otpauth', '<svg']) expect(blob).not.toContain(secretish);
  });
});
