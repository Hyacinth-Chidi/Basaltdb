import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminRepo } from '../src/auth/admin-repo.js';
import { resetAdmin } from '../src/cli/reset-admin.js';
import { createPool } from '../src/db/meta.js';
import { startServer } from '../src/start.js';
import { testConfig } from './helpers/app.js';
import { startPg, type TestPg } from './helpers/pg.js';

let pgc: TestPg;
beforeAll(async () => { pgc = await startPg(18); }, 180_000);
afterAll(async () => { await pgc?.stop(); });

describe('startServer', () => {
  it('boots end to end and serves healthz', async () => {
    const s = await startServer({ ...testConfig(pgc), httpPort: 0 }, { logger: false });
    try {
      expect(await (await fetch(`${s.url}/api/healthz`)).json()).toEqual({ ok: true });
      expect(await (await fetch(`${s.url}/api/auth/session`)).json()).toMatchObject({ setupState: 'needed' });
    } finally {
      await s.close();
    }
  });

  it('starts although a non-primary server is down', async () => {
    const config = testConfig(pgc, {
      pgVersions: [17, 18], pgEndpoints: { 17: { host: '127.0.0.1', port: 1 }, 18: pgc.endpoint },
    });
    const s = await startServer({ ...config, httpPort: 0 }, { logger: false });
    await s.close();
  });

  it('cleans up and rethrows when listen fails', async () => {
    const first = await startServer({ ...testConfig(pgc), httpPort: 0 }, { logger: false });
    try {
      const port = Number(new URL(first.url).port);
      await expect(startServer({ ...testConfig(pgc), httpPort: port }, { logger: false })).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await first.close();
    }
  });
});

describe('reset-admin', () => {
  it('returns the app to first-run setup', async () => {
    const config = testConfig(pgc);
    const s = await startServer({ ...config, httpPort: 0 }, { logger: false });
    const meta = createPool(pgc.endpoint, pgc.user, pgc.password, config.metaDatabase, 2);
    try {
      const admins = new AdminRepo(meta, config.secretKey);
      await admins.startSetup('owner', 'hash', 'SECRET');
      await admins.completeSetup();
      expect(await admins.setupState()).toBe('done');
      await resetAdmin(admins, meta);
      expect(await admins.setupState()).toBe('needed');
      expect((await meta.query("select count(*)::int n from audit_log where action='admin.reset'")).rows[0].n).toBe(1);
    } finally {
      await meta.end();
      await s.close();
    }
  });
});
