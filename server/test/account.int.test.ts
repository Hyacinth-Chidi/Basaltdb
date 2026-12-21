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
    payload: { setupToken: a.deps.config.setupToken, username: 'owner', password: PW },
  });
  const cookie = cookieFrom(s);
  const info = (await a.app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie } })).json();
  const h = { cookie, 'x-csrf-token': info.csrfToken };
  const totpSecret = s.json().totpSecret as string;
  const code = await generate({ secret: totpSecret, epoch: Math.floor(a.clock.now() / 1000) });
  const v = await a.app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: h, payload: { code } });
  await a.app.inject({ method: 'POST', url: '/api/setup/finish', headers: h, payload: { savedRecoveryKit: true } });
  return { secret: totpSecret, codes: v.json().recoveryCodes };
}

const post = (url: string, headers: Record<string, string>, payload: unknown, ip = '9.9.9.9') =>
  t.app.inject({ method: 'POST', url, headers, payload: payload as object, remoteAddress: ip });
const login = (code: string, password = PW, ip = '8.8.8.8') =>
  t.app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: ip, payload: { username: 'owner', password, code } });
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
    expect(ok.statusCode).toBe(204);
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

  it('audit rows carry no codes or secrets', async () => {
    const rows = (await t.deps.meta.query<{ action: string; detail: unknown }>(
      "select action, detail from audit_log where action like 'account.%'")).rows;
    expect(new Set(rows.map((r) => r.action))).toEqual(new Set([
      'account.password_changed', 'account.totp_reenrolled', 'account.recovery_codes_regenerated',
    ]));
    const blob = JSON.stringify(rows);
    for (const secretish of [PW, NEW_PW, secret, ...codes, 'otpauth', '<svg']) expect(blob).not.toContain(secretish);
  });
});
