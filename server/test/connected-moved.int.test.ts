import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { BackupView } from '@basalt/shared';
import pg from 'pg';
import { startConnectedTest, type ConnectedTest } from './helpers/connected.js';
import { startPg, type TestPg } from './helpers/pg.js';

let c: ConnectedTest;
let id: number;
/** Another Postgres, at another address. 16, so its identity differs. */
let other: TestPg;
/** Where the host name leads; by default, to one container. */
let addresses = ['127.0.0.1'];
const patch = async (body: object) => {
  const res = await c.call('PATCH', `/api/servers/${id}`, body);
  return res.statusCode === 204 ? 'saved' : res.json<{ error: string; message: string }>();
};

beforeAll(async () => {
  c = await startConnectedTest({ lookup: async () => addresses.map((address) => ({ address, family: 4 })) });
  other = await startPg(16, c.ext.password, { network: c.t.network, alias: 'other-app' });
  await c.sql('postgres', "create role shop_app login password 'app-pw'");
  await c.sql('postgres', 'create database shop owner shop_app');
  id = await c.connect();
  await c.adopt(id, 'shop', 'shop', 'shop_app');
}, 300_000);
afterAll(async () => { await other?.stop(); await c?.close(); });
beforeEach(() => { addresses = ['127.0.0.1']; });

describe('a host name that leads to two containers', () => {
  it('can’t be connected', async () => {
    addresses = ['172.20.0.3', '172.20.0.7'];
    const res = await c.call('POST', '/api/servers', { name: 'db', ...other.endpoint, user: other.user, password: other.password });
    expect(res.json()).toMatchObject({ error: 'ambiguous_host', message: expect.stringContaining('leads to 2 containers') });
  });

  it('stops backups and restores that would reach either', async () => {
    const good = await c.backup('shop');
    expect(good.status).toBe('succeeded');
    addresses = ['172.20.0.3', '172.20.0.7'];
    expect(await c.backup('shop')).toMatchObject({ status: 'failed', error: expect.stringContaining('could reach the wrong one') });
    const res = await c.call('POST', `/api/backups/${good.id}/restore`, { mode: 'replace', confirmName: 'shop' });
    expect(res.json()).toMatchObject({ error: 'ambiguous_host' });
  });
});

describe('a different server at the address', () => {
  it('is noticed before a backup or a restore', async () => {
    const good = (await c.call('GET', '/api/projects/shop/backups')).json<{ entries: BackupView[] }>().entries.find((b) => b.status === 'succeeded')!;
    await c.t.deps.meta.query('update server set system_identifier = $2 where id = $1', [id, 'another']);
    await c.t.deps.connected.load();
    try {
      expect(await c.backup('shop')).toMatchObject({ status: 'failed', error: expect.stringContaining('now leads to a different Postgres server') });
      expect((await c.call('POST', `/api/backups/${good.id}/restore`, { mode: 'replace', confirmName: 'shop' })).json()).toMatchObject({ error: 'different_server' });
    } finally {
      const { rows: [real] } = await c.t.pools.get({ connectedId: id }).query<{ id: string }>('select system_identifier::text as id from pg_control_system()');
      await c.t.deps.meta.query('update server set system_identifier = $2 where id = $1', [id, real!.id]);
      await c.t.deps.connected.load();
    }
  });
});

describe('Edit connection', () => {
  it('sends the saved password to no new address', async () => {
    expect(await patch({ port: other.endpoint.port })).toMatchObject({ error: 'password_needed' });
    expect(await patch({ host: 'evil' })).toMatchObject({ error: 'password_needed' });
    expect(await patch({ name: 'renamed' })).toBe('saved');
  });

  it('is refused while a backup of one of its projects runs', async () => {
    const { local } = c.t.deps.backups;
    const put = local.put.bind(local);
    let go!: () => void;
    const held = new Promise<void>((resolve) => { go = resolve; });
    local.put = async (...a) => { await held; return put(...a); };
    try {
      const running = c.backup('shop');
      await expect.poll(async () => patch({ name: 'later' })).toMatchObject({ error: 'busy' });
      go();
      expect((await running).status).toBe('succeeded');
    } finally {
      go();
      local.put = put;
    }
  });

  it('moves projects to another server only when told to, and only one that has their databases', async () => {
    const move = { ...other.endpoint, password: other.password };
    expect(await patch(move)).toMatchObject({ error: 'different_server', message: expect.stringContaining('1 project.') });
    expect(await patch({ ...move, moved: true })).toMatchObject({ error: 'databases_missing', message: expect.stringContaining('shop, shop_app') });

    const admin = new pg.Client({ ...other.endpoint, user: other.user, password: other.password, database: 'postgres' });
    await admin.connect();
    await admin.query("create role shop_app login password 'app-pw'");
    await admin.query('create database shop owner shop_app');
    await admin.end();
    expect(await patch({ ...move, moved: true })).toBe('saved');
    expect((await c.t.pools.get({ connectedId: id }).query('select current_setting(\'server_version_num\')::int / 10000 as v')).rows).toEqual([{ v: 16 }]);
    expect(await c.backup('shop')).toMatchObject({ status: 'succeeded', majorVersion: 16 });
  });
});
