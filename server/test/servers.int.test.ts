import { fileURLToPath } from 'node:url';
import net from 'node:net';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { probeServer } from '../src/servers/probe.js';
import { ServerRegistry } from '../src/servers/registry.js';
import { makeTestApp, testConfig, type TestApp } from './helpers/app.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

describe('server registry', () => {
  let pg17: TestPg, pg18: TestPg, meta: pg.Pool, config: Config, registry: ServerRegistry;

  beforeAll(async () => {
    // One admin password for both, as in production (the registry uses a single config credential).
    const password = 'shared-admin-pw';
    [pg17, pg18] = await Promise.all([startPg(17, password), startPg(18, password)]);
    await ensureMetaDatabase(pg18.endpoint, pg18.user, pg18.password, 'basalt');
    meta = createPool(pg18.endpoint, pg18.user, pg18.password, 'basalt');
    await runMigrations(meta, MIGRATIONS_DIR);
    config = testConfig(pg18, {
      pgVersions: [17, 18, 19], pgPrimaryVersion: 18,
      pgEndpoints: { 17: pg17.endpoint, 18: pg18.endpoint, 19: pg18.endpoint },
    });
    registry = new ServerRegistry(meta, config);
  }, 180_000);

  afterAll(async () => {
    await meta?.end();
    await Promise.all([pg17?.stop(), pg18?.stop()]);
  });

  it('reports online servers with live stats', async () => {
    await registry.syncManaged();
    const v = await registry.probeAll();
    expect(v.map((s) => [s.name, s.status])).toEqual([
      ['basalt-pg17', 'online'], ['basalt-pg18', 'online'], ['basalt-pg19', 'version-mismatch'],
    ]);
    expect(v[1]).toMatchObject({ isPrimary: true, majorVersion: 18 });
    expect(v[1]!.maxConnections).toBeGreaterThan(0);
    expect(v[2]!.statusDetail).toBe('expected 19, found 18');
  });

  it('reports an unreachable server as offline with a COMPOSE_PROFILES hint', async () => {
    const r = await probeServer({ host: '127.0.0.1', port: 1 }, 'basalt_admin', 'x', 19);
    expect(r).toMatchObject({ status: 'offline' });
    expect((r as { detail: string }).detail).toBe(
      "can't reach 127.0.0.1:1 — is basalt-pg19 running? Check that pg19 is in COMPOSE_PROFILES.",
    );
  });

  it('reports a wrong password as a login failure, not a missing profile', async () => {
    const r = await probeServer(pg18.endpoint, 'basalt_admin', 'definitely-wrong', 18);
    expect(r).toMatchObject({ status: 'offline' });
    const detail = (r as { detail: string }).detail;
    expect(detail).toBe(`reachable at ${pg18.endpoint.host}:${pg18.endpoint.port} but login as basalt_admin failed — check BASALT_PG_ADMIN_PASSWORD.`);
    expect(detail).not.toContain('definitely-wrong');
  });

  it('reports other failures with their error text', async () => {
    // A TCP listener that hangs up immediately: reachable, but not a working Postgres.
    const srv = net.createServer((sock) => sock.destroy());
    await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = srv.address() as net.AddressInfo;
      const r = await probeServer({ host: '127.0.0.1', port }, 'basalt_admin', 'x', 18);
      expect(r).toMatchObject({ status: 'offline' });
      const detail = (r as { detail: string }).detail;
      expect(detail).toContain(`probe of 127.0.0.1:${port} failed:`);
      expect(detail).not.toContain('COMPOSE_PROFILES');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  it('disables versions removed from config', async () => {
    const reg2 = new ServerRegistry(meta, { ...config, pgVersions: [17, 18] });
    await reg2.syncManaged();
    expect((await reg2.probeAll()).find((s) => s.majorVersion === 19)!.status).toBe('disabled');
  });
});

describe('server routes', () => {
  let t: TestApp;
  beforeAll(async () => { t = await makeTestApp(); await t.app.ready(); }, 120_000);
  afterAll(async () => { await t?.close(); });

  it('requires login', async () => {
    expect((await t.app.inject({ method: 'GET', url: '/api/servers' })).statusCode).toBe(401);
    expect((await t.app.inject({ method: 'GET', url: '/api/health/vps' })).statusCode).toBe(401);
  });
});
