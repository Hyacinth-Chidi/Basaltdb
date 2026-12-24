import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AdminRepo } from '../src/auth/admin-repo.js';
import { ToolError, type PgTools, type ToolRun } from '../src/backups/pg-tools.js';
import { resetAdmin } from '../src/cli/reset-admin.js';
import type { Config } from '../src/config.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { startServer, startWhenRecovered } from '../src/start.js';
import { StartupError } from '../src/startup/guards.js';
import { testConfig } from './helpers/app.js';
import { startPg, type TestPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

let pgc: TestPg;
let backupDir: string;
beforeAll(async () => {
  pgc = await startPg(18);
  backupDir = await mkdtemp(path.join(tmpdir(), 'basalt-main-'));
}, 180_000);
afterAll(async () => {
  await pgc?.stop();
  if (backupDir) await rm(backupDir, { recursive: true, force: true });
});

/** This machine's disk may be fuller than the backup floor allows. */
const ROOMY_DISK = { freeBytes: 500 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 };
const cfg = (over: Partial<Config> = {}): Config => testConfig(pgc, { localBackupDir: backupDir, ...over });

/** A pg_dump stand-in that runs until it is killed. */
function hangingTools(): { tools: PgTools; started: () => number; killed: () => boolean } {
  let started = 0;
  let killed = false;
  return {
    started: () => started,
    killed: () => killed,
    tools: {
      run: (): ToolRun => {
        started++;
        const stdout = new PassThrough();
        let reject!: (e: Error) => void;
        const done = new Promise<void>((_resolve, r) => { reject = r; });
        done.catch(() => {});
        return {
          stdin: new PassThrough(), stdout, done,
          kill: () => {
            killed = true;
            stdout.end();
            reject(new ToolError('pg_dump failed: stopped by SIGTERM', null, ''));
          },
        };
      },
    },
  };
}

describe('startServer', () => {
  it('boots end to end and serves healthz', async () => {
    const s = await startServer({ ...cfg(), httpPort: 0 }, { logger: false });
    try {
      expect(await (await fetch(`${s.url}/api/healthz`)).json()).toEqual({ ok: true });
      expect(await (await fetch(`${s.url}/api/auth/session`)).json()).toMatchObject({ setupState: 'needed' });
    } finally {
      await s.close();
    }
  });

  it('starts although a non-primary server is down', async () => {
    const config = cfg({
      pgVersions: [17, 18], pgEndpoints: { 17: { host: '127.0.0.1', port: 1 }, 18: pgc.endpoint },
    });
    const s = await startServer({ ...config, httpPort: 0 }, { logger: false });
    await s.close();
  });

  it('refuses to start while a version left out of BASALT_PG_VERSIONS still has projects', async () => {
    const config = cfg();
    await (await startServer({ ...config, httpPort: 0 }, { logger: false })).close();
    const meta = createPool(pgc.endpoint, pgc.user, pgc.password, config.metaDatabase, 1);
    try {
      await meta.query("insert into server (name, kind, major_version, host, port) values ('basalt-pg17', 'managed', 17, 'h', 5432) on conflict (name) do nothing");
      await meta.query(
        "insert into project (name, display_name, server_id, db_name, role_name, status) select 'old-app', 'old-app', id, 'old_app', 'old_app', 'ready' from server where name = 'basalt-pg17'",
      );
      const p = startServer({ ...config, httpPort: 0 }, { logger: false });
      await expect(p).rejects.toBeInstanceOf(StartupError);
      await expect(p).rejects.toThrow(/^Postgres 17 still has 1 project, but BASALT_PG_VERSIONS doesn’t list it\./);
    } finally {
      await meta.query("delete from project where name = 'old-app'");
      await meta.end();
    }
  });

  it('refuses to start while a disaster recovery is still in progress (R25)', async () => {
    const config = cfg();
    await (await startServer({ ...config, httpPort: 0 }, { logger: false })).close();
    const meta = createPool(pgc.endpoint, pgc.user, pgc.password, config.metaDatabase, 1);
    try {
      await meta.query("insert into setting (key, value) values ('dr_in_progress', '{}'::jsonb) on conflict (key) do nothing");
      const p = startServer({ ...config, httpPort: 0 }, { logger: false });
      await expect(p).rejects.toBeInstanceOf(StartupError);
      await expect(p).rejects.toThrow('A disaster recovery is still in progress: run restore-from-storage again to finish.');
    } finally {
      await meta.query("delete from setting where key = 'dr_in_progress'");
      await meta.end();
    }
  });

  it('waits instead of exiting while a disaster recovery is in progress, and starts once it has finished (final review I5)', async () => {
    const config = cfg();
    await (await startServer({ ...config, httpPort: 0 }, { logger: false })).close();
    const meta = createPool(pgc.endpoint, pgc.user, pgc.password, config.metaDatabase, 1);
    const lines: string[] = [];
    try {
      await meta.query("insert into setting (key, value) values ('dr_in_progress', '{}'::jsonb) on conflict (key) do nothing");
      // Waiting keeps the process (and its container) up, so `docker compose exec … restore-from-storage` still works.
      const starting = startWhenRecovered({ ...config, httpPort: 0 }, { logger: false, pollMs: 200, log: (l) => lines.push(l) });
      let settled = false;
      starting.then(() => { settled = true; }, () => { settled = true; });
      await sleep(1500);
      expect(settled).toBe(false);
      expect(lines).toEqual([
        'A disaster recovery is still in progress: run restore-from-storage again to finish. The dashboard starts once it has finished.',
      ]);
      await meta.query("delete from setting where key = 'dr_in_progress'");
      const s = await starting;
      try {
        expect(await (await fetch(`${s!.url}/api/healthz`)).json()).toEqual({ ok: true });
      } finally {
        await s!.close();
      }

      // Shut down while waiting: it stops without starting.
      await meta.query("insert into setting (key, value) values ('dr_in_progress', '{}'::jsonb)");
      const stop = new AbortController();
      const waiting = startWhenRecovered({ ...config, httpPort: 0 }, { logger: false, pollMs: 200, log: () => {}, signal: stop.signal });
      await sleep(500);
      stop.abort();
      expect(await waiting).toBeNull();
    } finally {
      await meta.query("delete from setting where key = 'dr_in_progress'");
      await meta.end();
    }
  });

  it('cleans up and rethrows when listen fails', async () => {
    const first = await startServer({ ...cfg(), httpPort: 0 }, { logger: false });
    try {
      const port = Number(new URL(first.url).port);
      await expect(startServer({ ...cfg(), httpPort: port }, { logger: false })).rejects.toThrow(/EADDRINUSE/);
    } finally {
      await first.close();
    }
  });

  it('main starts with nothing saved (local storage) and stops cleanly', async () => {
    const config = cfg();
    await ensureMetaDatabase(pgc.endpoint, pgc.user, pgc.password, config.metaDatabase);
    const meta = createPool(pgc.endpoint, pgc.user, pgc.password, config.metaDatabase, 2);
    try {
      await runMigrations(meta, MIGRATIONS_DIR);
      // The last nightly slot never ran here, so startup catches it up: in the background, after listening.
      await meta.query('delete from nightly_run');
      await meta.query("delete from setting where key = 'backup_storage'");
      const hung = hangingTools();
      const s = await startServer({ ...config, httpPort: 0 }, { logger: false, tools: hung.tools, statfs: async () => ROOMY_DISK });
      let running: { id: number; location: string };
      try {
        expect(await (await fetch(`${s.url}/api/healthz`)).json()).toEqual({ ok: true });
        // The catch-up's dump of Basalt's own data, still running, goes to this VPS's folder.
        running = await (async () => {
          for (let i = 0; i < 300; i++) {
            const row = (await meta.query("select id, location from backup where kind = 'meta' and status = 'running'")).rows[0];
            if (row && hung.started() > 0) return row as { id: number; location: string };
            await sleep(100);
          }
          throw new Error('the catch-up never started its backup');
        })();
        expect(running.location).toBe('local');
        expect(hung.killed()).toBe(false);
      } finally {
        await s.close();
      }
      // Closing killed the running tool and waited for the catch-up to wind down: nothing is left running.
      expect(hung.killed()).toBe(true);
      expect((await meta.query('select status, error from backup where id = $1', [running.id])).rows[0]).toEqual({
        status: 'failed', error: 'pg_dump was stopped because Basaltdb is shutting down',
      });
      expect((await meta.query("select count(*)::int n from backup where status = 'running'")).rows[0].n).toBe(0);
      expect((await meta.query('select count(*)::int n from nightly_run where finished_at is not null')).rows[0].n).toBe(1);
      expect((await stat(path.join(backupDir, 'manifest.json'))).isFile()).toBe(true);
    } finally {
      await meta.end();
    }
  });
});

describe('reset-admin', () => {
  it('returns the app to first-run setup', async () => {
    const config = cfg();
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
