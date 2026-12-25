import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startConnectedTest, type ConnectedTest } from './helpers/connected.js';

/** Servers older than any Basalt manages: the newest pg_restore can't restore onto them (pg-tools.ts, usesOldClient). */
describe.each([13, 16] as const)('a connected Postgres %i', (major) => {
  let c: ConnectedTest;
  const app = { user: 'shop_app', password: 'app-pw' };
  beforeAll(async () => {
    c = await startConnectedTest({}, major);
    await c.sql('postgres', "create role shop_app login password 'app-pw'");
    await c.sql('postgres', 'create database shop owner shop_app');
    await c.sql('postgres', "alter database shop set timezone to 'Africa/Lagos'");
    await c.sql('shop', "create table orders (id int generated always as identity primary key, note text); insert into orders (note) values ('first')", app);
    const id = await c.connect();
    expect(await c.adopt(id, 'shop', 'shop', 'shop_app')).toMatchObject({ majorVersion: major });
    expect((await c.call('POST', '/api/projects/shop/password', { password: 'app-pw' })).statusCode).toBe(204);
  }, 300_000);
  afterAll(async () => { await c?.close(); });

  it('restores over it, and as new', async () => {
    const good = await c.backup('shop');
    expect(good).toMatchObject({ status: 'succeeded', majorVersion: major });
    await c.sql('shop', "insert into orders (note) values ('after the backup')", app);

    const over = await c.restore(good.id, { mode: 'replace', confirmName: 'shop' });
    expect(over).toMatchObject({ status: 'succeeded', error: null });
    expect(await c.sql('shop', "select note, current_setting('timezone') as tz from orders", app)).toEqual([{ note: 'first', tz: 'Africa/Lagos' }]);
    expect((await c.sql('postgres', 'select datname::text as n from pg_database where not datistemplate order by 1')).map((r) => r.n)).toEqual(['postgres', 'shop']);

    const made = await c.restore(good.id, { mode: 'new' });
    expect(made).toMatchObject({ status: 'succeeded', error: null });
  }, 180_000);

  it('Cancel in the SQL editor stops the query', async () => {
    const runId = crypto.randomUUID();
    const run = c.call('POST', '/api/projects/shop/sql/run', { runId, sql: 'select pg_sleep(60)', readOnly: true });
    await expect.poll(async () => (await c.sql('postgres', "select count(*)::int as n from pg_stat_activity where query = 'select pg_sleep(60)' and state = 'active'"))[0]!.n, { timeout: 10_000 }).toBeGreaterThan(0);
    const started = Date.now();
    await c.call('POST', `/api/projects/shop/sql/cancel`, { runId });
    expect((await run).json()).toMatchObject({ status: 'cancelled' });
    // Asked to stop, not cut off (that takes 5 s and may leave a write to finish).
    expect(Date.now() - started).toBeLessThan(3000);
  }, 60_000);
});
