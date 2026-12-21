import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Config } from '../src/config.js';
import { HbaManager } from '../src/hba/manager.js';
import { renderInternetRules } from '../src/hba/render.js';
import { AdminPools } from '../src/servers/admin-pools.js';
import { ContainerHbaStore, startManagedPg, type ManagedPg } from './helpers/managed-pg.js';

const logger = { info: () => {}, warn: () => {}, error: () => {} };
const projects = [{ dbName: 'app_a', roleName: 'app_a' }];

describe('HbaManager', () => {
  let managed: ManagedPg;
  let pools: AdminPools;
  let store: ContainerHbaStore;

  beforeAll(async () => {
    managed = await startManagedPg(18);
    pools = new AdminPools({
      pgEndpoints: { 18: managed.endpoint }, pgAdminUser: 'basalt_admin', pgAdminPassword: managed.adminPassword,
    } as unknown as Config);
    store = new ContainerHbaStore(managed);
  }, 180_000);

  afterAll(async () => {
    await pools?.closeAll();
    await managed?.stop();
  });

  const ruleCount = async (): Promise<number> =>
    Number((await pools.get(18).query("select count(*) from pg_hba_file_rules where database @> array['app_a']")).rows[0].count);

  it('sync renders, validates and reloads', async () => {
    const hba = new HbaManager({ store, pools, listInternetProjects: async () => projects, logger });
    await hba.sync(18);
    expect(await store.read(18)).toBe(renderInternetRules(projects));
    expect(await ruleCount()).toBe(1);
  });

  it('restores the previous file when pg_hba_file_rules reports an error', async () => {
    const before = await store.read(18);
    const hba = new HbaManager({
      store, pools, listInternetProjects: async () => projects, logger,
      render: () => 'hostssl app_a app_a all nonsense-method\n',
    });
    await expect(hba.sync(18)).rejects.toMatchObject({ status: 500, code: 'hba_failed' });
    expect(await store.read(18)).toBe(before);
    expect((await pools.get(18).query('select 1 as ok')).rows[0].ok).toBe(1);
    expect(await ruleCount()).toBe(1);
  });

  it('restores the previous file when the validation query fails', async () => {
    const before = await store.read(18);
    const failing = {
      get: () => ({
        query: async () => { throw new Error('connection reset'); },
      }),
    } as unknown as AdminPools;
    const hba = new HbaManager({ store, pools: failing, listInternetProjects: async () => [], logger });
    await expect(hba.sync(18)).rejects.toThrow('connection reset');
    expect(await store.read(18)).toBe(before);
  });

  it('surfaces the original error when the restore also fails', async () => {
    const errors: string[] = [];
    let writes = 0;
    const flaky = {
      read: () => store.read(18),
      write: async (m: number, c: string) => {
        if (++writes === 2) throw new Error('disk full');
        await store.write(m, c);
      },
    };
    const hba = new HbaManager({
      store: flaky, pools, listInternetProjects: async () => projects,
      logger: { ...logger, error: (m) => errors.push(m) },
      render: () => 'hostssl app_a app_a all nonsense-method\n',
    });
    await expect(hba.sync(18)).rejects.toMatchObject({ code: 'hba_failed' });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('Postgres 18');
    // Put a valid file back for the tests that follow.
    await new HbaManager({ store, pools, listInternetProjects: async () => projects, logger }).sync(18);
  });

  it('serialises concurrent syncs', async () => {
    // The first sync's project lookup is slow, so unserialised syncs would finish in the opposite order.
    let calls = 0;
    const listInternetProjects = async () => {
      if (calls++ === 0) {
        await new Promise((r) => setTimeout(r, 400));
        return [{ dbName: 'app_a', roleName: 'app_a' }];
      }
      return [{ dbName: 'app_b', roleName: 'app_b' }];
    };
    const hba = new HbaManager({ store, pools, listInternetProjects, logger });
    await Promise.all([hba.sync(18), hba.sync(18)]);
    expect(await store.read(18)).toBe(renderInternetRules([{ dbName: 'app_b', roleName: 'app_b' }]));
  });

  it('is a no-op without a store', async () => {
    const infos: string[] = [];
    const hba = new HbaManager({
      store: null, pools, listInternetProjects: async () => { throw new Error('must not be called'); },
      logger: { info: (m) => infos.push(m), warn: () => {}, error: () => {} },
    });
    await hba.sync(18);
    await hba.ensureSynced(18);
    expect(infos).toEqual(['pg_hba is not managed here (BASALT_HBA_DIR unset)']);
  });
});
