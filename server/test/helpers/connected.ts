import pg from 'pg';
import type { AdoptableDatabases, BackupView, ProjectDetail, RestoreJobView } from '@basalt/shared';
import { expect } from 'vitest';
import { makeTestApp, type AdminSession, type TestApp } from './app.js';
import { startPg, type TestMajor, type TestPg } from './pg.js';

export type Method = 'GET' | 'POST' | 'PATCH' | 'DELETE';

/** A test app and a Postgres of the owner's own (never 18, so its identity differs from the managed one). */
export interface ConnectedTest {
  t: TestApp; s: AdminSession; ext: TestPg;
  call(method: Method, url: string, payload?: unknown): ReturnType<TestApp['app']['inject']>;
  /** SQL on the owner's server, as its superuser unless `as` says otherwise. */
  sql(db: string, text: string, as?: { user: string; password: string }): Promise<Array<Record<string, unknown>>>;
  connect(name?: string): Promise<number>;
  databases(id: number): Promise<AdoptableDatabases>;
  adopt(id: number, dbName: string, name: string, roleName: string): Promise<ProjectDetail>;
  backup(name: string): Promise<BackupView>;
  restore(backupId: number, body: unknown): Promise<RestoreJobView>;
  close(): Promise<void>;
}

export async function startConnectedTest(opts: Parameters<typeof makeTestApp>[0] = {}, major: TestMajor = 17): Promise<ConnectedTest> {
  const t = await makeTestApp(opts);
  let ext: TestPg;
  try {
    ext = await startPg(major, undefined, { network: t.network, alias: 'old-app' });
  } catch (e) {
    await t.close();
    throw e;
  }
  await t.app.ready();
  const s = await t.adminSession();
  const call: ConnectedTest['call'] = (method, url, payload) =>
    t.app.inject({ method, url, headers: s.headers, ...(payload === undefined ? {} : { payload: payload as object }) });
  const until = async <T>(what: string, fn: () => Promise<T | undefined>): Promise<T> => {
    const end = Date.now() + 120_000;
    for (;;) {
      const v = await fn();
      if (v !== undefined) return v;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  };
  return {
    t, s, ext, call,
    async sql(db, text, as = { user: ext.user, password: ext.password }) {
      const c = new pg.Client({ ...ext.endpoint, ...as, database: db });
      c.on('error', () => {});
      await c.connect();
      try {
        const r = await c.query(text) as unknown as pg.QueryResult | pg.QueryResult[];
        return (Array.isArray(r) ? r[r.length - 1]! : r).rows as Array<Record<string, unknown>>;
      } finally {
        await c.end();
      }
    },
    async connect(name = 'old-app') {
      const res = await call('POST', '/api/servers', { name, ...ext.endpoint, user: ext.user, password: ext.password });
      expect(res.statusCode, res.body).toBe(201);
      return res.json<{ id: number }>().id;
    },
    async databases(id) {
      const res = await call('GET', `/api/servers/${id}/databases`);
      expect(res.statusCode, res.body).toBe(200);
      return res.json();
    },
    async adopt(id, dbName, name, roleName) {
      const res = await call('POST', `/api/servers/${id}/adopt`, { dbName, name, roleName });
      expect(res.statusCode, res.body).toBe(201);
      return (await call('GET', `/api/projects/${name}`)).json();
    },
    async backup(name) {
      const started = await call('POST', `/api/projects/${name}/backups`);
      expect(started.statusCode, started.body).toBeLessThan(300);
      const { id } = started.json<BackupView>();
      return until(`backup ${id}`, async () => (await call('GET', `/api/projects/${name}/backups`)).json<{ entries: BackupView[] }>()
        .entries.find((b) => b.id === id && b.status !== 'running'));
    },
    async restore(backupId, body) {
      const started = await call('POST', `/api/backups/${backupId}/restore`, body);
      expect(started.statusCode, started.body).toBeLessThan(300);
      const { id } = started.json<RestoreJobView>();
      return until(`restore ${id}`, async () => {
        const job = (await call('GET', `/api/restores/${id}`)).json<RestoreJobView>();
        return job.status === 'running' ? undefined : job;
      });
    },
    async close() {
      await t.close();
      await ext.stop();
    },
  };
}
