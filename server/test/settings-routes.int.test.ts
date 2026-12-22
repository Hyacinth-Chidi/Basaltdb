import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AuditPage, SettingsView } from '@basalt/shared';
import { makeTestApp, type AdminSession, type TestApp } from './helpers/app.js';

let t: TestApp;
let s: AdminSession;

beforeAll(async () => {
  t = await makeTestApp();
  await t.app.ready();
  s = await t.adminSession();
}, 120_000);
afterAll(async () => { await t?.close(); });

const put = (url: string, payload: unknown) => t.app.inject({ method: 'PUT', url, headers: s.headers, payload: payload as object });
const get = (url: string) => t.app.inject({ method: 'GET', url, headers: s.headers });
const DEFAULTS = { majorVersion: 18, connectionLimit: 40, backupsEnabled: true, internetAccess: false, editorTimeoutSeconds: 60 };

describe('settings routes', () => {
  it('starts with the dashboard hostname and the built-in defaults', async () => {
    const res = await get('/api/settings');
    expect(res.statusCode).toBe(200);
    expect(res.json<SettingsView>()).toEqual({ publicHost: 'db.test', publicHostIsDefault: true, defaults: DEFAULTS });
  });

  it('stores a public host lowercased and goes back to the default with null', async () => {
    const res = await put('/api/settings/public-host', { publicHost: '  DB.Example.ORG ' });
    expect(res.statusCode).toBe(200);
    expect(res.json<SettingsView>()).toMatchObject({ publicHost: 'db.example.org', publicHostIsDefault: false });
    expect((await get('/api/settings')).json<SettingsView>().publicHost).toBe('db.example.org');
    for (const ok of ['203.0.113.7', 'localhost', 'a-b.c1', '123.example.org', '1.2.3.example']) {
      expect((await put('/api/settings/public-host', { publicHost: ok })).statusCode, ok).toBe(200);
    }
    const reset = await put('/api/settings/public-host', { publicHost: null });
    expect(reset.json<SettingsView>()).toMatchObject({ publicHost: 'db.test', publicHostIsDefault: true });
  });

  it('rejects public hosts that are neither an IPv4 literal nor a hostname', async () => {
    for (const bad of ['fe80::1%eth0', '2001:db8::1', '::1', '[2001:db8::1]', '', 'has space', 'under_score.org', '-lead.org', 'trail-.org', 'a..b', 'x/y', 'http://db.org', `${'a'.repeat(64)}.org`, `${'a.'.repeat(130)}org`, 'db.org:5432',
      // All-numeric last label: an IPv4-looking name that isn't a valid address, which no DNS name can be.
      '999.1.1.1', '10.0.0.256', '1.2.3', '1.2.3.4.5', 'db.123', '42']) {
      const res = await put('/api/settings/public-host', { publicHost: bad });
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error).toBe('invalid_input');
    }
    expect((await put('/api/settings/public-host', {})).statusCode).toBe(400);
    expect((await put('/api/settings/public-host', { publicHost: 5 })).statusCode).toBe(400);
  });

  it('updates the defaults within the allowed ranges and only for an enabled version', async () => {
    const next = { majorVersion: 18, connectionLimit: 25, backupsEnabled: false, internetAccess: true, editorTimeoutSeconds: 120 };
    const res = await put('/api/settings/defaults', next);
    expect(res.statusCode).toBe(200);
    expect(res.json<SettingsView>().defaults).toEqual(next);
    expect((await get('/api/settings')).json<SettingsView>().defaults).toEqual(next);
    const cases: Array<Record<string, unknown>> = [
      { ...next, majorVersion: 19 }, { ...next, connectionLimit: 0 }, { ...next, connectionLimit: 501 },
      { ...next, editorTimeoutSeconds: 0 }, { ...next, editorTimeoutSeconds: 601 }, { ...next, backupsEnabled: 'yes' },
      { ...next, connectionLimit: 1.5 },
    ];
    for (const bad of cases) {
      const r = await put('/api/settings/defaults', bad);
      expect(r.statusCode, JSON.stringify(bad)).toBe(400);
      expect(r.json().error).toBe('invalid_input');
    }
    expect((await get('/api/settings')).json<SettingsView>().defaults).toEqual(next);
  });

  it('writes small audit rows for settings changes', async () => {
    await put('/api/settings/public-host', { publicHost: 'audit.example.org' });
    await put('/api/settings/defaults', { ...DEFAULTS, connectionLimit: 33 });
    const page = (await get('/api/audit?limit=200')).json<AuditPage>();
    const host = page.entries.find((e) => e.action === 'settings.public_host' && (e.detail as { publicHost?: string })?.publicHost === 'audit.example.org');
    expect(host).toMatchObject({ detail: { publicHost: 'audit.example.org' } });
    const defaults = page.entries.find((e) => e.action === 'settings.defaults');
    expect(defaults).toBeDefined();
    expect((defaults!.detail as { fields: string[] }).fields.sort()).toEqual(['backupsEnabled', 'connectionLimit', 'editorTimeoutSeconds', 'internetAccess'].sort());
  });
});
