import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { AppError } from '../src/errors.js';
import { requireAdmin } from '../src/http/security.js';
import { makeTestApp } from './helpers/app.js';

type TestApp = Awaited<ReturnType<typeof makeTestApp>>;
let t: TestApp;
let spa: TestApp;
let staticDir: string;

beforeAll(async () => {
  staticDir = mkdtempSync(join(tmpdir(), 'basalt-static-'));
  writeFileSync(join(staticDir, 'index.html'), '<!doctype html><title>Basalt</title>');
  [t, spa] = await Promise.all([makeTestApp(), makeTestApp({ staticDir })]);
  t.app.post('/api/_t', { preHandler: requireAdmin }, async () => ({ ok: true }));
  t.app.get('/api/_apperr', async () => { throw new AppError(409, 'name_taken', 'x'); });
  await t.app.ready();
  await spa.app.ready();
}, 180_000);
afterAll(async () => {
  await t?.close();
  await spa?.close();
  if (staticDir) rmSync(staticDir, { recursive: true, force: true });
});

it('answers healthz', async () => expect((await t.app.inject({ method: 'GET', url: '/api/healthz' })).json()).toEqual({ ok: true }));
it('sends security headers', async () => {
  const r = await t.app.inject({ method: 'GET', url: '/api/healthz' });
  expect(r.headers['content-security-policy']).toContain("default-src 'self'");
  expect(r.headers['content-security-policy']).toContain("frame-ancestors 'none'");
});
it('rejects cross-origin writes', async () => {
  const r = await t.app.inject({ method: 'POST', url: '/api/_t', headers: { origin: 'https://evil.example' } });
  expect(r.statusCode).toBe(403);
  expect(r.json().error).toBe('bad_origin');
});
it('requires the CSRF header on authenticated writes', async () => {
  const { token, session } = await t.deps.sessions.create('admin', { ip: 'x', userAgent: 'ua' });
  const cookie = `basalt_session=${token}`;
  expect((await t.app.inject({ method: 'POST', url: '/api/_t', headers: { cookie } })).json().error).toBe('csrf');
  expect((await t.app.inject({ method: 'POST', url: '/api/_t', headers: { cookie, 'x-csrf-token': 'wrong' } })).statusCode).toBe(403);
  expect((await t.app.inject({ method: 'POST', url: '/api/_t', headers: { cookie, 'x-csrf-token': session.csrfToken } })).statusCode).toBe(200);
});
it('gates writes sent to a percent-encoded /api path', async () => {
  const evil = await t.app.inject({ method: 'POST', url: '/%61pi/_t', headers: { origin: 'https://evil.example' } });
  expect(evil.statusCode).toBe(403);
  expect(evil.json().error).toBe('bad_origin');
  const { token } = await t.deps.sessions.create('admin', { ip: 'x', userAgent: 'ua' });
  const noCsrf = await t.app.inject({ method: 'POST', url: '/%61pi/_t', headers: { cookie: `basalt_session=${token}` } });
  expect(noCsrf.statusCode).toBe(403);
  expect(noCsrf.json().error).toBe('csrf');
});
it('requires an admin session', async () => expect((await t.app.inject({ method: 'POST', url: '/api/_t' })).statusCode).toBe(401));
it('rejects a setup session on admin routes', async () => {
  const { token, session } = await t.deps.sessions.create('setup', { ip: 'x', userAgent: 'ua' });
  const r = await t.app.inject({ method: 'POST', url: '/api/_t', headers: { cookie: `basalt_session=${token}`, 'x-csrf-token': session.csrfToken } });
  expect(r.statusCode).toBe(401);
  expect(r.json().error).toBe('unauthenticated');
});
it('returns JSON 404 for unknown api routes', async () => {
  const r = await t.app.inject({ method: 'GET', url: '/api/nope' });
  expect(r.statusCode).toBe(404);
  expect(r.json().error).toBe('not_found');
});
it('routes answer errors in Basalt’s own shape when static files are served too, as in the real image', async () => {
  const { token, session } = await spa.deps.sessions.create('admin', { ip: 'x', userAgent: 'ua' });
  const headers = { cookie: `basalt_session=${token}`, 'x-csrf-token': session.csrfToken };
  const missing = await spa.app.inject({ method: 'GET', url: '/api/projects/nope', headers });
  expect([missing.statusCode, missing.json()]).toEqual([404, { error: 'not_found', message: 'No such project.' }]);
  const invalid = await spa.app.inject({ method: 'POST', url: '/api/projects', headers, payload: { name: 'shop' } });
  expect([invalid.statusCode, invalid.json().error]).toEqual([400, 'invalid_input']);
  const malformed = await spa.app.inject({ method: 'POST', url: '/api/projects', headers: { ...headers, 'content-type': 'application/json' }, payload: '{' });
  expect([malformed.statusCode, malformed.json().error]).toEqual([400, 'bad_request']);
});
it('serves the SPA fallback when staticDir is set', async () => {
  expect((await spa.app.inject({ method: 'GET', url: '/server-health' })).body).toContain('<title>Basalt</title>');
  expect((await spa.app.inject({ method: 'GET', url: '/api/nope' })).statusCode).toBe(404);
});
it('exposes a controllable clock', () => {
  const before = t.clock.now();
  t.clock.advance(30_000);
  expect(t.clock.now()).toBe(before + 30_000);
});

it('marks every /api response no-store, but not static assets', async () => {
  expect((await t.app.inject({ method: 'GET', url: '/api/healthz' })).headers['cache-control']).toBe('no-store');
  expect((await t.app.inject({ method: 'GET', url: '/api/nope' })).headers['cache-control']).toBe('no-store');
  const page = await spa.app.inject({ method: 'GET', url: '/index.html' });
  expect(page.statusCode).toBe(200);
  expect(page.headers['cache-control']).not.toBe('no-store');
});

it('maps a thrown AppError to its status and JSON body', async () => {
  const r = await t.app.inject({ method: 'GET', url: '/api/_apperr' });
  expect(r.statusCode).toBe(409);
  expect(r.json()).toEqual({ error: 'name_taken', message: 'x' });
});
