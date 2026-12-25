import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seal } from '../src/crypto/secretbox.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { checkPrimaryVersion, checkRemovedVersions, checkSecretKey, StartupError } from '../src/startup/guards.js';
import { testConfig } from './helpers/app.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

describe('checkSecretKey', () => {
  let c: TestPg;
  let meta: pg.Pool;
  beforeAll(async () => {
    c = await startPg(18);
    await ensureMetaDatabase(c.endpoint, c.user, c.password, 'basalt');
    meta = createPool(c.endpoint, c.user, c.password, 'basalt');
    await runMigrations(meta, MIGRATIONS_DIR);
  }, 120_000);
  afterAll(async () => { await meta?.end(); await c?.stop(); });

  const keyA = randomBytes(32);
  const keyB = randomBytes(32);

  it('stores a check value on first run and passes with the same key', async () => {
    await checkSecretKey(meta, keyA);
    const r = await meta.query("select value from setting where key = 'key_check'");
    expect(r.rowCount).toBe(1);
    expect(typeof r.rows[0].value.sealed).toBe('string');
    await checkSecretKey(meta, keyA);
  });
  it('throws the recovery-kit message for a different key', async () => {
    await checkSecretKey(meta, keyA);
    const p = checkSecretKey(meta, keyB);
    await expect(p).rejects.toThrow(/does not match the key this install was set up with/);
    await expect(p).rejects.toBeInstanceOf(StartupError);
  });
  it('on an upgraded install, checks the key against the stored 2FA secret before sealing a check value', async () => {
    // An M1 install has an admin but no check value yet.
    await meta.query("delete from setting where key = 'key_check'");
    await meta.query(
      "insert into admin_user (id, username, password_hash, totp_secret_enc, setup_completed_at) values (1, 'owner', 'h', $1, now())",
      [seal(keyA, 'JBSWY3DPEHPK3PXP')],
    );
    try {
      const p = checkSecretKey(meta, keyB);
      await expect(p).rejects.toBeInstanceOf(StartupError);
      await expect(p).rejects.toThrow(/does not match the key this install was set up with/);
      expect((await meta.query("select 1 from setting where key = 'key_check'")).rowCount).toBe(0);
      await checkSecretKey(meta, keyA);
      expect((await meta.query("select 1 from setting where key = 'key_check'")).rowCount).toBe(1);
      await expect(checkSecretKey(meta, keyB)).rejects.toBeInstanceOf(StartupError);
    } finally {
      await meta.query('delete from admin_user');
    }
  });
});

describe('checkPrimaryVersion', () => {
  let c17: TestPg;
  let c18: TestPg;
  beforeAll(async () => {
    c17 = await startPg(17);
    c18 = await startPg(18, c17.password);
  }, 180_000);
  afterAll(async () => { await c17?.stop(); await c18?.stop(); });

  const cfg = (primary: 17 | 18) => testConfig(c18, {
    pgVersions: [17, 18], pgPrimaryVersion: primary,
    pgEndpoints: { 17: c17.endpoint, 18: c18.endpoint },
  });

  it('passes on a fresh install', async () => {
    await checkPrimaryVersion(cfg(18));
  });
  it('refuses when another enabled server holds the basalt database', async () => {
    await ensureMetaDatabase(c17.endpoint, c17.user, c17.password, 'basalt');
    await expect(checkPrimaryVersion(cfg(18))).rejects.toThrow(
      'The basalt database is on Postgres 17, but BASALT_PG_PRIMARY_VERSION is 18. Set BASALT_PG_PRIMARY_VERSION=17 in Dokploy (Environment), then deploy again.',
    );
  });
  it('passes when the primary has the database', async () => {
    await ensureMetaDatabase(c18.endpoint, c18.user, c18.password, 'basalt');
    await checkPrimaryVersion(cfg(18));
  });
  it('skips an unreachable server', async () => {
    const dead = { 17: { host: '127.0.0.1', port: 1 }, 18: c18.endpoint };
    await checkPrimaryVersion(testConfig(c18, { pgVersions: [17, 18], pgPrimaryVersion: 18, pgEndpoints: dead }));
  });
});

describe('checkRemovedVersions', () => {
  let c: TestPg;
  let meta: pg.Pool;
  beforeAll(async () => {
    c = await startPg(18);
    await ensureMetaDatabase(c.endpoint, c.user, c.password, 'basalt');
    meta = createPool(c.endpoint, c.user, c.password, 'basalt');
    await runMigrations(meta, MIGRATIONS_DIR);
  }, 120_000);
  afterAll(async () => { await meta?.end(); await c?.stop(); });

  const versions = (...pgVersions: number[]) => testConfig(c, { pgVersions, pgPrimaryVersion: 18 });
  const server = async (name: string, kind: 'managed' | 'connected', major: number): Promise<number> =>
    (await meta.query("insert into server (name, kind, major_version, host, port, status) values ($1, $2, $3, 'h', 5432, 'disabled') returning id",
      [name, kind, major])).rows[0].id;
  const project = (serverId: number, name: string, status: 'creating' | 'ready' | 'deleting') => meta.query(
    'insert into project (name, display_name, server_id, db_name, role_name, status) values ($1, $1, $2, $3, $3, $4)',
    [name, serverId, name.replaceAll('-', '_'), status]);

  it('passes on a fresh install', async () => {
    await checkRemovedVersions(meta, versions(18));
  });

  it('passes when a turned-off version has no projects', async () => {
    const s16 = await server('basalt-pg16', 'managed', 16);
    await server('basalt-pg19', 'managed', 19);
    await project(await server('basalt-pg18', 'managed', 18), 'on-eighteen', 'ready');
    // Projects on a connected server are not governed by BASALT_PG_VERSIONS.
    await project(await server('elsewhere', 'connected', 15), 'on-connected', 'ready');
    await checkRemovedVersions(meta, versions(18));
    await project(s16, 'on-sixteen', 'creating');
    await checkRemovedVersions(meta, versions(16, 18));
  });

  it('refuses while a version left out of BASALT_PG_VERSIONS still has projects, of any status', async () => {
    const s17 = await server('basalt-pg17', 'managed', 17);
    await project(s17, 'on-seventeen', 'ready');
    await project(s17, 'leaving-seventeen', 'deleting');
    const p = checkRemovedVersions(meta, versions(16, 18));
    await expect(p).rejects.toBeInstanceOf(StartupError);
    await expect(p).rejects.toThrow(
      'Postgres 17 still has 2 projects, but BASALT_PG_VERSIONS doesn’t list it. Add 17 back to BASALT_PG_VERSIONS ' +
      '(and pg17 to COMPOSE_PROFILES) in Dokploy (Environment), then deploy again. A version can be turned off only when it has no projects (including unfinished creates or deletes).',
    );
    await expect(checkRemovedVersions(meta, versions(18))).rejects.toThrow(
      'Postgres 16 still has 1 project and Postgres 17 still has 2 projects, but BASALT_PG_VERSIONS doesn’t list them. ' +
      'Add 16 and 17 back to BASALT_PG_VERSIONS (and pg16 and pg17 to COMPOSE_PROFILES) in Dokploy (Environment), then deploy again. ' +
      'A version can be turned off only when it has no projects (including unfinished creates or deletes).',
    );
    await checkRemovedVersions(meta, versions(16, 17, 18));
  });
});
