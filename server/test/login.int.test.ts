import { generate } from 'otplib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256Hex } from '../src/crypto/tokens.js';
import { cookieFrom, makeTestApp } from './helpers/app.js';

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;
const PW = 'correct horse battery';
let t: TestApp;
let proxied: TestApp;
let secret: string;
let codes: string[];
let proxiedSecret: string;

/** Completes first-run setup through the API; the setup code consumes the current TOTP step. */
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

beforeAll(async () => {
  [t, proxied] = await Promise.all([makeTestApp(), makeTestApp({ trustProxy: true })]);
  await Promise.all([t.app.ready(), proxied.app.ready()]);
  ({ secret, codes } = await completeSetup(t));
  proxiedSecret = (await completeSetup(proxied)).secret;
}, 180_000);
afterAll(async () => { await t?.close(); await proxied?.close(); });

/** Setup already spent the current TOTP step, so every fresh TOTP login moves to the next one first. */
async function freshCode(a: TestApp, s: string): Promise<string> {
  a.clock.advance(30_000);
  return generate({ secret: s, epoch: Math.floor(a.clock.now() / 1000) });
}
const login = (code: string, ip = '9.9.9.9', password = PW, email = 'owner@example.com') =>
  t.app.inject({ method: 'POST', url: '/api/auth/login', remoteAddress: ip, payload: { email, password, code } });
const GENERIC = { error: 'invalid_credentials', message: 'Wrong email, password or code.' };

describe('background requests', () => {
  it('a background request does not move last_seen_at', async () => {
    const a = await t.adminSession();
    const lastSeen = async () => (await t.deps.meta.query<{ t: Date }>('select last_seen_at as t from session where id_hash = $1', [sha256Hex(a.token)])).rows[0]!.t.getTime();
    const before = await lastSeen();
    t.clock.advance(5 * 60_000);
    const bg = await t.app.inject({ method: 'GET', url: '/api/auth/session', headers: { ...a.headers, 'x-basalt-background': '1' } });
    expect(bg.json().authenticated).toBe(true);
    expect(await lastSeen()).toBe(before);
    const normal = await t.app.inject({ method: 'GET', url: '/api/auth/session', headers: a.headers });
    expect(normal.json().authenticated).toBe(true);
    expect(await lastSeen()).toBe(before + 5 * 60_000);
  });
});

describe('login', () => {
  it('refuses login before setup is done', async () => {
    const early = await makeTestApp();
    try {
      await early.app.ready();
      const r = await early.app.inject({ method: 'POST', url: '/api/auth/login', payload: { email: 'owner@example.com', password: PW, code: '123456' } });
      expect(r.statusCode).toBe(409);
      expect(r.json().error).toBe('setup_needed');
    } finally { await early.close(); }
  }, 120_000);

  it('logs in with a TOTP code and rejects its replay', async () => {
    const code = await freshCode(t, secret);
    const ok = await login(code);
    expect(ok.statusCode).toBe(200);
    expect(ok.headers['set-cookie']).toMatch(/basalt_session=.*HttpOnly.*SameSite=Lax/i);
    expect(ok.json().csrfToken).toEqual(expect.any(String));
    expect((await login(code)).json().error).toBe('invalid_credentials');
  });

  it('accepts a code from the next step (phone clock slightly fast)', async () => {
    const code = await generate({ secret, epoch: Math.floor(t.clock.now() / 1000) + 60 }); // one step past the next fresh step
    t.clock.advance(30_000);
    expect((await login(code, '9.9.9.8')).statusCode).toBe(200);
  });

  it('rejects a code two steps ahead', async () => {
    const code = await generate({ secret, epoch: Math.floor(t.clock.now() / 1000) + 90 });
    t.clock.advance(30_000);
    expect((await login(code, '9.9.9.7')).json().error).toBe('invalid_credentials');
  });

  it('answers 401, not 500, when the stored last step is ahead of the server clock (clock stepped back)', async () => {
    const before = (await t.deps.meta.query('select totp_last_step from admin_user where id = 1')).rows[0].totp_last_step;
    const code = await freshCode(t, secret);
    await t.deps.meta.query('update admin_user set totp_last_step = $1 where id = 1', [Math.floor(t.clock.now() / 30_000) + 5]);
    try {
      const r = await login(code, '9.9.9.6');
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual(GENERIC);
    } finally {
      await t.deps.meta.query('update admin_user set totp_last_step = $1 where id = 1', [before]);
    }
  });

  it('gives one generic error for every wrong part', async () => {
    const good = await freshCode(t, secret);
    for (const r of [
      await login('000000'),
      await login(good, '9.9.9.8', 'wrong password!!'),
      await login(good, '9.9.9.8', PW, 'nobody'),
    ]) {
      expect(r.statusCode).toBe(401);
      expect(r.json()).toEqual(GENERIC);
    }
  });

  it('asks for the code once the password is right, and opens no session before it', async () => {
    const ask = (password: string, code?: string) => t.app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: '2.2.2.1', payload: { email: 'owner@example.com', password, ...(code === undefined ? {} : { code }) },
    });
    const wrong = await ask('wrong password!!');
    expect(wrong.statusCode).toBe(401);
    expect(wrong.json()).toEqual({ error: 'invalid_credentials', message: 'Wrong email or password.' });
    for (const code of [undefined, '', '  ']) {
      const r = await ask(PW, code);
      expect(r.statusCode).toBe(200);
      expect(r.json()).toEqual({ codeNeeded: true });
      expect(r.cookies).toEqual([]);
    }
    expect((await ask(PW, await freshCode(t, secret))).json().csrfToken).toEqual(expect.any(String));
  });

  it('being asked for the code does not clear the throttle', async () => {
    const ask = (code?: string) => t.app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: '2.2.2.2', payload: { email: 'owner@example.com', password: PW, ...(code ? { code } : {}) },
    });
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++) { statuses.push((await ask()).statusCode); statuses.push((await ask('000000')).statusCode); }
    expect(statuses).toEqual([200, 401, 200, 401, 200, 429]);
  });

  it('takes the email in any capitals, with spaces around it', async () => {
    expect((await login(await freshCode(t, secret), '2.2.2.3', PW, ' Owner@Example.COM ')).statusCode).toBe(200);
  });

  it('an account from before emails still signs in with its username', async () => {
    await t.deps.meta.query("update admin_user set email = 'Owner.1' where id = 1");
    try {
      expect((await login(await freshCode(t, secret), '2.2.2.4', PW, 'Owner.1')).statusCode).toBe(200);
    } finally {
      await t.deps.meta.query("update admin_user set email = 'owner@example.com' where id = 1");
    }
  });

  it('accepts each recovery code once', async () => {
    expect((await login(codes[0].toUpperCase(), '7.7.7.7')).statusCode).toBe(200);
    expect((await login(codes[0], '7.7.7.6')).statusCode).toBe(401);
  });

  it('revokes the presented session on login (no fixation)', async () => {
    const first = await login(codes[3], '5.5.5.1');
    const old = cookieFrom(first);
    const second = await t.app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: '5.5.5.1', headers: { cookie: old, 'x-csrf-token': first.json().csrfToken },
      payload: { email: 'owner@example.com', password: PW, code: codes[4] },
    });
    expect(second.statusCode).toBe(200);
    const info = (c: string) => t.app.inject({ method: 'GET', url: '/api/auth/session', headers: { cookie: c } });
    expect((await info(old)).json().authenticated).toBe(false);
    expect((await info(cookieFrom(second))).json().authenticated).toBe(true);
  });

  it('blocks an IP after 5 failures', async () => {
    for (let i = 0; i < 5; i++) await login('000000', '6.6.6.6');
    expect((await login(await freshCode(t, secret), '6.6.6.6')).statusCode).toBe(429);
    expect((await login('000000', '6.6.6.6')).json().error).toBe('too_many_attempts');
  });

  it('counts attempts before any await, so a concurrent burst cannot bypass the throttle', async () => {
    const rs = await Promise.all(Array.from({ length: 10 }, () => login('000000', '3.3.3.3')));
    const statuses = rs.map((r) => r.statusCode);
    expect(statuses.filter((s) => s === 401)).toHaveLength(5);
    expect(statuses.filter((s) => s === 429)).toHaveLength(5);
  });

  it('throttle keys on forwarded client IP', async () => {
    const send = (xff: string, code: string) => proxied.app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: '172.18.0.5', headers: { 'x-forwarded-for': xff },
      payload: { email: 'owner@example.com', password: PW, code },
    });
    for (let i = 0; i < 5; i++) await send('203.0.113.1', '000000');
    expect((await send('203.0.113.1', await freshCode(proxied, proxiedSecret))).statusCode).toBe(429);
    expect((await send('203.0.113.2', await freshCode(proxied, proxiedSecret))).statusCode).toBe(200);
  });

  it('believes only the named proxy: another container on its network can’t make up addresses', async () => {
    const named = await makeTestApp({ trustProxy: ['dokploy-traefik'], proxyLookup: async () => [{ address: '10.0.1.5' }] });
    try {
      await completeSetup(named);
      const send = (from: string, xff: string) => named.app.inject({
        method: 'POST', url: '/api/auth/login', remoteAddress: from, headers: { 'x-forwarded-for': xff },
        payload: { email: 'owner@example.com', password: 'not the password', code: '000000' },
      });
      // An app: a new address every time, but one throttle.
      const codes: number[] = [];
      for (let i = 0; i < 6; i++) codes.push((await send('10.0.1.77', `203.0.113.${i}`)).statusCode);
      expect(codes.at(-1)).toBe(429);
      // Traefik: each visitor has their own.
      for (let i = 0; i < 5; i++) await send('10.0.1.5', '203.0.113.50');
      expect((await send('10.0.1.5', '203.0.113.50')).statusCode).toBe(429);
      expect((await send('10.0.1.5', '203.0.113.51')).statusCode).toBe(401);
    } finally {
      await named.close();
    }
  });

  it('trusts exactly one proxy hop: a spoofed leftmost X-Forwarded-For entry does not escape the throttle', async () => {
    const send = (xff: string, code: string) => proxied.app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: '172.18.0.5', headers: { 'x-forwarded-for': xff },
      payload: { email: 'owner@example.com', password: PW, code },
    });
    // The proxy appends the real client IP (rightmost); whatever the client put to its left is attacker-controlled.
    for (let i = 0; i < 5; i++) await send(`spoof${i}.a.a.a, 203.0.113.9`, '000000');
    expect((await send('b.b.b.b, 203.0.113.9', await freshCode(proxied, proxiedSecret))).statusCode).toBe(429);
    expect((await send('b.b.b.b, 203.0.113.10', await freshCode(proxied, proxiedSecret))).statusCode).toBe(200);
  });
});

describe('logout', () => {
  it('logs out and logs out others', async () => {
    const hdr = (r: { cookies: Array<{ name: string; value: string }>; json(): { csrfToken: string } }) =>
      ({ cookie: cookieFrom(r), 'x-csrf-token': r.json().csrfToken });
    const post = (url: string, headers: object) => t.app.inject({ method: 'POST', url, headers });

    const a = await login(codes[5], '4.4.4.1');
    const ha = hdr(a);
    await post('/api/auth/logout-others', ha); // drop leftovers from earlier tests
    const b = await login(codes[6], '4.4.4.2');
    const hb = hdr(b);

    const others = await post('/api/auth/logout-others', ha);
    expect(others.statusCode).toBe(200);
    expect(others.json()).toEqual({ revoked: 1 });
    expect((await post('/api/auth/logout', hb)).statusCode).toBe(401);

    const out = await post('/api/auth/logout', ha);
    expect(out.statusCode).toBe(204);
    expect(out.headers['set-cookie']).toMatch(/basalt_session=;/);
    expect((await post('/api/auth/logout', ha)).statusCode).toBe(401);
  });
});

describe('audit', () => {
  it('writes audit rows without secrets', async () => {
    const rows = (await t.deps.meta.query("select action, detail::text d from audit_log where action like 'auth.%'")).rows;
    const actions = new Set(rows.map((r) => r.action));
    for (const a of ['auth.login_failed', 'auth.login', 'auth.logout_others']) expect(actions.has(a)).toBe(true);
    const all = rows.map((r) => r.d ?? '').join();
    expect(all).not.toContain(PW);
    expect(all).not.toContain('wrong password!!');
    expect(all).not.toContain(secret);
    for (const c of codes) expect(all).not.toContain(c);
    expect(rows.find((r) => r.action === 'auth.login_failed')!.d).toContain('"email"');
    expect(rows.filter((r) => r.action === 'auth.login').map((r) => r.d)).toContain('{"method": "recovery_code"}');
  });
});
