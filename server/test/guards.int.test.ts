import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { checkPrimaryVersion, checkSecretKey, StartupError } from '../src/startup/guards.js';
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
      'The basalt database is on Postgres 17, but BASALT_PG_PRIMARY_VERSION is 18. Set BASALT_PG_PRIMARY_VERSION=17 in deploy/.env, then start again.',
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
