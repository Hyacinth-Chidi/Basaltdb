import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ProjectMonitoring, RunningQuery } from '@basalt/shared';
import { SampleRepo } from '../src/monitoring/repo.js';
import { MetricsSampler } from '../src/monitoring/sampler.js';
import { makeTestApp, type AdminSession, type TestApp } from './helpers/app.js';

let t: TestApp;
let s: AdminSession;
let samples: SampleRepo;
let ids: { shop: number; blog: number };
const passwords: Record<string, string> = {};
const errors: string[] = [];
const logger = { info: () => {}, warn: () => {}, error: (m: string) => { errors.push(m); } };

const get = async <T>(url: string): Promise<T> => {
  const res = await t.app.inject({ method: 'GET', url, headers: s.headers });
  expect(res.statusCode, res.body).toBe(200);
  return res.json<T>();
};
const running = () => get<RunningQuery[]>('/api/projects/shop/queries');
const monitoring = (name = 'shop') => get<ProjectMonitoring>(`/api/projects/${name}/monitoring`);
const cancel = (body: unknown, name = 'shop') => t.app.inject({ method: 'POST', url: `/api/projects/${name}/queries/cancel`, headers: s.headers, payload: body as object });
/** A session as the project's app would have it. */
async function appSession(name: 'shop' | 'blog'): Promise<pg.Client> {
  const c = new pg.Client({ ...t.pg.endpoint, user: name, password: passwords[name]!, database: name, application_name: 'my-app' });
  c.on('error', () => {});
  await c.connect();
  return c;
}
async function until<T>(fn: () => Promise<T | undefined>): Promise<T> {
  for (const end = Date.now() + 15_000; ;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

beforeAll(async () => {
  t = await makeTestApp();
  await t.app.ready();
  s = await t.adminSession();
  for (const name of ['shop', 'blog']) {
    const res = await t.app.inject({ method: 'POST', url: '/api/projects', headers: s.headers, payload: { name, majorVersion: 18, internetAccess: false, backupsEnabled: false } });
    expect(res.statusCode, res.body).toBe(201);
    passwords[name] = (await t.projects.revealPassword(name, 'show', { ip: '127.0.0.1' }));
  }
  const { rows } = await t.deps.meta.query<{ id: number; name: string }>('select id, name from project');
  ids = { shop: rows.find((r) => r.name === 'shop')!.id, blog: rows.find((r) => r.name === 'blog')!.id };
  samples = new SampleRepo(t.deps.meta);
}, 180_000);
afterAll(async () => { await t?.close(); });

describe('samples', () => {
  it('five minutes become one point with the average and the highest; a day keeps its last size', async () => {
    const at = (min: number) => new Date(Date.UTC(2026, 0, 5, 23, min));
    await samples.add(at(50), [{ projectId: ids.shop, connections: 2, sizeBytes: 100 }, { projectId: ids.blog, connections: 1, sizeBytes: 5 }]);
    await samples.add(at(54), [{ projectId: ids.shop, connections: 9, sizeBytes: 300 }]);
    await samples.add(at(55), [{ projectId: ids.shop, connections: 4, sizeBytes: 200 }]);
    await samples.add(at(61), [{ projectId: ids.shop, connections: 4, sizeBytes: 250 }]);
    expect(await samples.connections(ids.shop, at(0))).toEqual([
      { at: at(50).toISOString(), average: 5.5, highest: 9 }, { at: at(55).toISOString(), average: 4, highest: 4 }, { at: at(60).toISOString(), average: 4, highest: 4 },
    ]);
    expect(await samples.sizes(ids.shop)).toEqual([{ day: '2026-01-05', bytes: 200 }, { day: '2026-01-06', bytes: 250 }]);
  });

  it('skips a project that is gone, and drops what is older than 30 days', async () => {
    await samples.add(new Date('2026-01-06T12:00:00Z'), [{ projectId: 999_999, connections: 1, sizeBytes: 1 }, { projectId: ids.blog, connections: 3, sizeBytes: 7 }]);
    await samples.purge(new Date('2026-02-05T00:10:00Z'));
    expect((await samples.connections(ids.blog, new Date(0))).map((p) => p.highest)).toEqual([3]);
    expect((await samples.connections(ids.shop, new Date(0)))).toEqual([]);
    expect(await samples.sizes(ids.shop)).toEqual([{ day: '2026-01-06', bytes: 250 }]);
    await samples.purge(new Date('2027-01-01T00:00:00Z'));
    expect(await samples.sizes(ids.shop)).toEqual([]);
  });

  it('a round records every project that can be asked, and one failure is logged once', async () => {
    const sampler = new MetricsSampler({ projects: { listReady: async () => (await Promise.all([t.projects.getReady('shop'), t.projects.getReady('blog')])) }, figures: (r) => t.deps.stats.figures(r), samples, logger });
    const c = await appSession('shop');
    try {
      await Promise.all([sampler.tick(), sampler.tick()]);   // the second waits for the first instead of doubling it
    } finally {
      await c.end();
    }
    const m = await monitoring();
    expect(m.connectionPoints).toEqual([{ at: expect.any(String), average: 1, highest: 1 }]);
    expect(m.sizePoints).toEqual([{ day: expect.any(String), bytes: expect.any(Number) }]);
    expect((await monitoring('blog')).connectionPoints[0]).toMatchObject({ highest: 0 });

    const broken = new MetricsSampler({ projects: { listReady: async () => { throw new Error('no database'); } }, figures: async () => new Map(), samples, logger });
    await broken.tick();
    await broken.tick();
    expect(errors).toEqual(['Could not record monitoring samples: no database']);
  });

  it('a server that is offline adds nothing, and what was recorded still shows', async () => {
    await t.deps.meta.query("update server set status = 'offline'");
    try {
      const before = await monitoring();
      expect(before).toMatchObject({ reachable: false, connections: null, sizeBytes: null, cacheHitRatio: null, slowQueries: null });
      expect(before.connectionPoints).toHaveLength(1);
      expect((await t.deps.stats.figures([await t.projects.getReady('shop')])).size).toBe(0);
    } finally {
      await t.deps.meta.query("update server set status = 'online'");
    }
  });
});

describe('queries', () => {
  it('lists the slowest, without Basalt’s own', async () => {
    const c = await appSession('shop');
    try {
      await c.query('create table orders as select g as id from generate_series(1, 1000) g');
      await c.query('select count(*) from orders, pg_sleep(0.2)');
    } finally {
      await c.end();
    }
    const m = await monitoring();
    expect(m.reachable).toBe(true);
    expect(m.cacheHitRatio).toBeGreaterThan(0);
    expect(m.cacheHitRatio).toBeLessThanOrEqual(1);
    expect(m.slowQueries![0]).toMatchObject({ query: 'select count(*) from orders, pg_sleep($1)', calls: 1, rows: 1 });
    expect(m.slowQueries![0]!.meanMs).toBeGreaterThan(190);
    expect(m.slowQueries!.length).toBeLessThanOrEqual(10);
    expect(m.slowQueries!.some((q) => /pg_stat_database|pg_total_relation_size/.test(q.query))).toBe(false);
  });

  it('shows what runs now and cancels exactly that query', async () => {
    const [c, other] = [await appSession('shop'), await appSession('blog')];
    try {
      const sleeping = c.query("select pg_sleep(30), 'mine'").then(() => 'finished', (e: Error) => e.message);
      const elsewhere = other.query('select pg_sleep(30)').then(() => 'finished', (e: Error) => e.message);
      const q = await until(async () => (await running()).find((r) => r.query.includes("'mine'")));
      expect(q).toMatchObject({ role: 'shop', application: 'my-app', state: 'running' });
      expect((await running()).map((r) => r.role)).toEqual(['shop']);

      // Another query of the same process, or another project's: nothing is stopped.
      expect((await cancel({ pid: q.pid, startedAt: '1700000000.123456' })).statusCode).toBe(404);
      expect((await cancel({ pid: q.pid, startedAt: q.startedAt }, 'blog')).json()).toMatchObject({ error: 'not_running' });
      expect((await running())).toHaveLength(1);

      expect((await cancel({ pid: q.pid, startedAt: q.startedAt })).statusCode).toBe(204);
      expect(await sleeping).toMatch(/canceling statement due to user request/);
      expect((await cancel({ pid: q.pid, startedAt: q.startedAt })).json()).toMatchObject({ error: 'not_running', message: 'That query has already finished.' });
      const { rows } = await t.deps.meta.query("select target, detail from audit_log where action = 'query.cancelled'");
      expect(rows).toEqual([{ target: 'shop', detail: { user: 'shop', sql: "select pg_sleep(30), 'mine'" } }]);

      const theirs = await until(async () => (await get<RunningQuery[]>('/api/projects/blog/queries'))[0]);
      expect((await cancel({ pid: theirs.pid, startedAt: theirs.startedAt }, 'blog')).statusCode).toBe(204);
      expect(await elsewhere).toMatch(/canceling/);
    } finally {
      await Promise.all([c.end(), other.end()]);
    }
  });

  it('says when a query waits for a lock, and shows a transaction left open', async () => {
    const [holder, waiter] = [await appSession('shop'), await appSession('shop')];
    try {
      await holder.query('begin');
      await holder.query('lock table orders');
      const blocked = waiter.query('select count(*) from orders').catch(() => {});
      const states = await until(async () => {
        const all = await running();
        return all.some((r) => r.state === 'waiting') ? all.map((r) => r.state).sort() : undefined;
      });
      expect(states).toEqual(['open-transaction', 'waiting']);
      await holder.query('rollback');
      await blocked;
    } finally {
      await Promise.all([holder.end(), waiter.end()]);
    }
  });
});
