import { copyFile, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { NATIVE_PG_HOME } from './helpers/native-pg.js';
import { startPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

let pg: Awaited<ReturnType<typeof startPg>>;
beforeAll(async () => { pg = await startPg(18); }, 120_000);
afterAll(() => pg.stop());

it('creates the meta database idempotently', async () => {
  await ensureMetaDatabase(pg.endpoint, pg.user, pg.password, 'basalt');
  await ensureMetaDatabase(pg.endpoint, pg.user, pg.password, 'basalt');
  const pool = createPool(pg.endpoint, pg.user, pg.password, 'postgres');
  const r = await pool.query("select count(*)::int as n from pg_database where datname = 'basalt'");
  expect(r.rows[0].n).toBe(1); await pool.end();
});
it('applies migrations once, even when run concurrently', async () => {
  const pool = createPool(pg.endpoint, pg.user, pg.password, 'basalt');
  const [a, b] = await Promise.all([runMigrations(pool, MIGRATIONS_DIR), runMigrations(pool, MIGRATIONS_DIR)]);
  expect([...a, ...b]).toEqual(['001_init.sql', '002_projects.sql', '003_totp_pending_session.sql', '004_backups.sql', '005_backup_db_size.sql', '006_sql_editor.sql', '007_connected_servers.sql', '008_monitoring.sql', '009_email_login.sql']);
  expect(await runMigrations(pool, MIGRATIONS_DIR)).toEqual([]);
  const t = await pool.query("select table_name from information_schema.tables where table_schema='public' order by 1");
  expect(t.rows.map(r => r.table_name)).toEqual(['admin_user','audit_log','backup','basalt_migration','connection_sample','nightly_run','project','query_history','recovery_code','restore_job','saved_query','server','session','setting','size_sample']);
  await pool.end();
});

it('runs Postgres with the required settings', async () => {
  const pool = createPool(pg.endpoint, pg.user, pg.password, 'postgres');
  try {
    const show = async (name: string) => (await pool.query(`show ${name}`)).rows[0][name];
    expect(await show('shared_preload_libraries')).toBe('pg_stat_statements');
    expect(await show('password_encryption')).toBe('scram-sha-256');
    if (!NATIVE_PG_HOME) expect(await show('data_directory')).toBe('/var/lib/postgresql/18/docker');
    await pool.query('create extension if not exists pg_stat_statements');
  } finally {
    await pool.end();
  }
});

it('survives an idle client being terminated (pool error does not crash the process)', async () => {
  const pool = createPool(pg.endpoint, pg.user, pg.password, 'postgres');
  const admin = createPool(pg.endpoint, pg.user, pg.password, 'postgres', 1);
  const warn = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const pid = (await pool.query('select pg_backend_pid() as pid')).rows[0].pid as number;
    const errored = new Promise<void>((resolve) => pool.once('error', () => resolve()));
    await admin.query('select pg_terminate_backend($1)', [pid]);
    await errored;
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('pool error'));
    expect((await pool.query('select 1 as n')).rows[0].n).toBe(1);
  } finally {
    warn.mockRestore();
    await pool.end(); await admin.end();
  }
});

it('migration 009 keeps the sign-in of an account made before it: the username, and 2FA on', async () => {
  await ensureMetaDatabase(pg.endpoint, pg.user, pg.password, 'before_emails');
  const pool = createPool(pg.endpoint, pg.user, pg.password, 'before_emails');
  const before = await mkdtemp(path.join(tmpdir(), 'basalt-migrations-'));
  try {
    for (const f of await readdir(MIGRATIONS_DIR)) if (f < '009') await copyFile(path.join(MIGRATIONS_DIR, f), path.join(before, f));
    await runMigrations(pool, before);
    await pool.query("insert into admin_user (username, password_hash, totp_secret_enc, setup_completed_at) values ('owner', 'h', '\\x00', now())");
    expect(await runMigrations(pool, MIGRATIONS_DIR)).toEqual(['009_email_login.sql']);
    expect((await pool.query('select email, totp_enabled from admin_user')).rows).toEqual([{ email: 'owner', totp_enabled: true }]);
  } finally {
    await pool.end();
    await rm(before, { recursive: true, force: true });
  }
});

it('migration 002 creates project with the spec defaults', async () => {
  const pool = createPool(pg.endpoint, pg.user, pg.password, 'basalt');
  const s = await pool.query("insert into server (name, kind, major_version, host, port) values ('pg-t', 'managed', 18, 'h', 5432) returning id");
  const r = await pool.query(
    "insert into project (name, display_name, server_id, db_name, role_name) values ('p1', 'P1', $1, 'p1', 'p1') returning *", [s.rows[0].id]);
  expect(r.rows[0]).toMatchObject({
    internet_access: false, backups_enabled: true, retention_days: 14, connection_limit: 40,
    editor_timeout_seconds: 60, source: 'created', status: 'creating', password_enc: null,
  });
  await expect(pool.query(
    "insert into project (name, display_name, server_id, db_name, role_name) values ('p2', 'P2', $1, 'p1', 'p2')", [s.rows[0].id])).rejects.toThrow(/unique/);
  const c = await pool.query(
    "select table_name, column_name from information_schema.columns where column_name in ('hmac','totp_pending_enc','totp_pending_at') order by 2");
  expect(c.rows.map(x => `${x.table_name}.${x.column_name}`)).toEqual(['recovery_code.hmac', 'admin_user.totp_pending_at', 'admin_user.totp_pending_enc']);
  await pool.end();
});
