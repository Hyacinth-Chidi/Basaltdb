import { generate } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { cookieFrom, makeTestApp } from './helpers/app.js';

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;
const PASSWORD = 'correct horse battery';
let t: TestApp;
let fresh: TestApp;
let race: TestApp;
let plain: TestApp;
let TOKEN: string;

beforeAll(async () => {
  [t, fresh, race, plain] = await Promise.all([makeTestApp(), makeTestApp(), makeTestApp(), makeTestApp()]);
  await Promise.all([t.app.ready(), fresh.app.ready(), race.app.ready(), plain.app.ready()]);
  TOKEN = t.deps.config.setupToken;
}, 180_000);
afterAll(async () => { await t?.close(); await fresh?.close(); await race?.close(); await plain?.close(); });

const start = (a: TestApp, body: object, headers: object = {}) =>
  a.app.inject({ method: 'POST', url: '/api/setup/start', payload: body, headers });
const session = (a: TestApp, cookie?: string) =>
  a.app.inject({ method: 'GET', url: '/api/auth/session', headers: cookie ? { cookie } : {} });
const codeFor = (a: TestApp, secret: string) => generate({ secret, epoch: Math.floor(a.clock.now() / 1000) });

describe('first-run setup', () => {
  it('reports setup needed', async () => {
    expect((await session(t)).json()).toMatchObject({ setupState: 'needed', authenticated: false, email: null, csrfToken: null });
  });
  it('requires the setup token', async () => {
    const r = await start(t, { setupToken: 'nope'.repeat(8), email: 'owner@example.com', password: PASSWORD });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe('setup_token');
  });
  it('validates email and password', async () => {
    expect((await start(t, { setupToken: TOKEN, email: 'owner@example.com', password: 'short' })).statusCode).toBe(400);
    expect((await start(t, { setupToken: TOKEN, email: 'owner', password: PASSWORD })).statusCode).toBe(400);
    expect((await start(t, { setupToken: TOKEN })).statusCode).toBe(400);
  });
  it('refuses a cross-origin start', async () => {
    const r = await start(t, { setupToken: TOKEN, email: 'owner@example.com', password: PASSWORD }, { origin: 'https://evil.test' });
    expect(r.statusCode).toBe(403);
    expect(r.json().error).toBe('bad_origin');
  });
  it('rejects setup routes without a setup session', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/api/setup/recovery-kit' })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'POST', url: '/api/setup/verify-totp', payload: { code: '123456' } })).statusCode).toBe(401);
  });

  it('runs the full setup flow', async () => {
    const s = await start(t, { setupToken: TOKEN, email: 'owner@example.com', password: PASSWORD });
    expect(s.statusCode).toBe(200);
    const { totpSecret, totpUri, qrSvg } = s.json();
    expect(qrSvg).toContain('<svg');
    expect(totpUri).toContain('otpauth://totp/');
    const cookie = cookieFrom(s);
    const info = (await session(t, cookie)).json();
    expect(info).toMatchObject({ setupState: 'in-progress', authenticated: false, email: null });
    const h = { cookie, 'x-csrf-token': info.csrfToken };

    expect((await t.app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: { cookie }, payload: { code: '000000' } })).json().error).toBe('csrf');
    expect((await t.app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: h, payload: { code: '000000' } })).json().error).toBe('invalid_code');

    const code = await codeFor(t, totpSecret);
    const v = await t.app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: h, payload: { code } });
    expect(v.statusCode).toBe(200);
    expect(v.json().recoveryCodes).toHaveLength(10);
    // The setup code is spent: it cannot be replayed at login.
    const admin = await t.deps.admins.get();
    expect(admin?.totpEnabled).toBe(true);
    expect(admin?.totpLastStep).toBe(Math.floor(t.clock.now() / 1000 / 30));

    const kit = await t.app.inject({ method: 'GET', url: '/api/setup/recovery-kit', headers: h });
    expect(kit.json()).toEqual({ secretKey: t.deps.config.secretKey.toString('base64'), generatedFor: t.deps.config.publicOrigin });
    const fin = await t.app.inject({ method: 'POST', url: '/api/setup/finish', headers: h });
    expect(fin.statusCode).toBe(200);
    expect(fin.json().csrfToken).toBe(info.csrfToken);
    expect((await session(t, cookie)).json()).toMatchObject({ setupState: 'done', authenticated: true, email: 'owner@example.com', twoFactor: true, csrfToken: info.csrfToken });

    const rows = await t.deps.meta.query("select action, detail from audit_log where action = 'setup.completed'");
    expect(rows.rowCount).toBe(1);
    expect(JSON.stringify(rows.rows)).not.toContain(PASSWORD);
    expect(JSON.stringify(rows.rows)).not.toContain(totpSecret);
  });

  it('locks every setup route once done', async () => {
    expect((await start(t, { setupToken: TOKEN, email: 'x@example.com', password: PASSWORD })).json().error).toBe('setup_done');
    expect((await t.app.inject({ method: 'GET', url: '/api/setup/recovery-kit' })).json().error).toBe('setup_done');
    expect((await t.app.inject({ method: 'POST', url: '/api/setup/verify-totp', payload: { code: '123456' } })).json().error).toBe('setup_done');
    expect((await t.app.inject({ method: 'POST', url: '/api/setup/finish' })).json().error).toBe('setup_done');
  });
});

describe('setup with only an email and a password', () => {
  it('finishes without an authenticator, and the password alone then signs in', async () => {
    const s = await start(plain, { setupToken: TOKEN, email: '  Owner@Example.com ', password: PASSWORD });
    expect(s.statusCode).toBe(200);
    const cookie = cookieFrom(s);
    const h = { cookie, 'x-csrf-token': (await session(plain, cookie)).json().csrfToken };
    // The recovery kit is offered, not demanded.
    expect((await plain.app.inject({ method: 'GET', url: '/api/setup/recovery-kit', headers: h })).statusCode).toBe(200);
    expect((await plain.app.inject({ method: 'POST', url: '/api/setup/finish', headers: h })).statusCode).toBe(200);
    expect((await session(plain, cookie)).json()).toMatchObject({ setupState: 'done', authenticated: true, email: 'owner@example.com', twoFactor: false });
    expect((await plain.deps.meta.query('select 1 from recovery_code')).rowCount).toBe(0);

    const login = (payload: object) => plain.app.inject({ method: 'POST', url: '/api/auth/login', payload });
    expect((await login({ email: 'owner@example.com', password: PASSWORD })).json().csrfToken).toEqual(expect.any(String));
    expect((await login({ email: 'owner@example.com', password: 'not the password' })).statusCode).toBe(401);
  });
  it('an authenticator verified before setup started over is not asked for', async () => {
    const s1 = await start(fresh, { setupToken: TOKEN, email: 'owner@example.com', password: PASSWORD });
    const c1 = cookieFrom(s1);
    const h1 = { cookie: c1, 'x-csrf-token': (await session(fresh, c1)).json().csrfToken };
    const v = await fresh.app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: h1, payload: { code: await codeFor(fresh, s1.json().totpSecret) } });
    expect(v.statusCode).toBe(200);
    expect((await fresh.deps.admins.get())?.totpEnabled).toBe(true);
    await start(fresh, { setupToken: TOKEN, email: 'owner@example.com', password: PASSWORD });
    expect((await fresh.deps.admins.get())?.totpEnabled).toBe(false);
    // A check that began before the restart can't switch it on for the new secret, which nobody has scanned.
    await fresh.deps.admins.enableTotp(Math.floor(fresh.clock.now() / 30_000));
    expect((await fresh.deps.admins.get())?.totpEnabled).toBe(false);
  });
});

describe('restarting an incomplete setup', () => {
  it('needs the token and kills the old setup session', async () => {
    const first = await start(fresh, { setupToken: TOKEN, email: 'owner@example.com', password: PASSWORD });
    const c1 = cookieFrom(first);
    const csrf1 = (await session(fresh, c1)).json().csrfToken;
    expect((await start(fresh, { setupToken: 'x'.repeat(32), email: 'owner@example.com', password: PASSWORD })).statusCode).toBe(403);
    expect((await session(fresh, c1)).json().csrfToken).toBe(csrf1); // failed restart changed nothing

    const second = await start(fresh, { setupToken: TOKEN, email: 'owner2@example.com', password: PASSWORD });
    expect(second.statusCode).toBe(200);
    expect(second.json().totpSecret).not.toBe(first.json().totpSecret);
    const old = await fresh.app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: { cookie: c1, 'x-csrf-token': csrf1 }, payload: { code: '000000' } });
    expect(old.statusCode).toBe(401);
    const c2 = cookieFrom(second);
    expect((await session(fresh, c2)).json().setupState).toBe('in-progress');
  });
});

describe('concurrency', () => {
  it('keeps exactly one setup session when two starts race', async () => {
    const [a, b] = await Promise.all([
      start(race, { setupToken: TOKEN, email: 'racea@example.com', password: PASSWORD }),
      start(race, { setupToken: TOKEN, email: 'raceb@example.com', password: PASSWORD }),
    ]);
    expect([a.statusCode, b.statusCode]).toEqual([200, 200]);
    expect((await race.deps.meta.query('select count(*)::int as n from session')).rows[0].n).toBe(1);
    const statuses: number[] = [];
    for (const r of [a, b]) {
      const cookie = cookieFrom(r);
      const info = (await session(race, cookie)).json();
      const v = await race.app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: { cookie, 'x-csrf-token': info.csrfToken ?? 'x' }, payload: { code: '000000' } });
      statuses.push(v.statusCode);
    }
    expect(statuses.sort()).toEqual([400, 401]); // winner: invalid_code; loser: no session
  });

  it('mints recovery codes only once when the same code is verified twice at once', async () => {
    const s = await start(race, { setupToken: TOKEN, email: 'racec@example.com', password: PASSWORD });
    const cookie = cookieFrom(s);
    const h = { cookie, 'x-csrf-token': (await session(race, cookie)).json().csrfToken };
    const payload = { code: await codeFor(race, s.json().totpSecret) };
    const rs = await Promise.all([1, 2].map(() => race.app.inject({ method: 'POST', url: '/api/setup/verify-totp', headers: h, payload })));
    expect(rs.map((r) => r.statusCode).sort()).toEqual([200, 400]);
    expect((await race.deps.meta.query('select count(*)::int as n from recovery_code')).rows[0].n).toBe(10);
  });
});
