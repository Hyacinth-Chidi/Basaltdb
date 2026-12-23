import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AppError } from '../src/errors.js';
import { createPool, ensureMetaDatabase, runMigrations } from '../src/db/meta.js';
import { HISTORY_KEEP, HISTORY_SQL_CHARS, QueryHistoryRepo, SAVED_QUERY_LIMIT, SavedQueryRepo } from '../src/sql/repo.js';
import { startPg } from './helpers/pg.js';

const MIGRATIONS_DIR = fileURLToPath(new URL('../src/db/migrations', import.meta.url));

let container: Awaited<ReturnType<typeof startPg>>;
let pool: pg.Pool;
let saved: SavedQueryRepo;
let history: QueryHistoryRepo;
let serverId: number;

async function newProject(name: string): Promise<number> {
  const { rows } = await pool.query<{ id: number }>(
    `insert into project (name, display_name, server_id, db_name, role_name, status)
     values ($1, $1, $2, $3, $3, 'ready') returning id`,
    [name, serverId, name.replace(/-/g, '_')],
  );
  return rows[0]!.id;
}

async function rejection(p: Promise<unknown>): Promise<AppError> {
  try { await p; } catch (e) { return e as AppError; }
  throw new Error('expected a rejection');
}

const run = { readOnly: false, status: 'ok' as const, rowCount: 1, durationMs: 3, error: null };

beforeAll(async () => {
  container = await startPg(18);
  await ensureMetaDatabase(container.endpoint, container.user, container.password, 'basalt');
  pool = createPool(container.endpoint, container.user, container.password, 'basalt');
  await runMigrations(pool, MIGRATIONS_DIR);
  const { rows } = await pool.query<{ id: number }>(
    `insert into server (name, kind, major_version, host, port) values ('pg18', 'managed', 18, 'h', 5432) returning id`,
  );
  serverId = rows[0]!.id;
  saved = new SavedQueryRepo(pool);
  history = new QueryHistoryRepo(pool);
}, 120_000);
afterAll(async () => {
  await pool?.end();
  await container?.stop();
});

describe('saved queries', () => {
  it('saved queries are listed by name and their names are unique per project', async () => {
    const a = await newProject('names-a');
    const b = await newProject('names-b');
    await saved.create(a, 'zeta', 'select 3');
    await saved.create(a, 'Alpha', 'select 1');
    await saved.create(a, 'beta', 'select 2');
    expect((await saved.list(a)).map((q) => q.name)).toEqual(['Alpha', 'beta', 'zeta']);
    const e = await rejection(saved.create(a, 'beta', 'select 9'));
    expect(e).toMatchObject({ status: 409, code: 'name_taken', message: 'A saved query named “beta” already exists.' });
    const other = await saved.create(b, 'beta', 'select 4');      // another project may reuse a name
    expect(other).toMatchObject({ name: 'beta', sql: 'select 4' });
    expect(typeof other.createdAt).toBe('string');
  });

  it('a 201st saved query is refused', async () => {
    const p = await newProject('many-saved');
    await pool.query(
      `insert into saved_query (project_id, name, sql) select $1, 'q' || g, 'select 1' from generate_series(1, $2::int) g`,
      [p, SAVED_QUERY_LIMIT],
    );
    const e = await rejection(saved.create(p, 'one more', 'select 1'));
    expect(e).toMatchObject({ status: 409, code: 'too_many', message: 'This project already has 200 saved queries.' });
  });

  it("update and delete refuse another project's saved query with 404", async () => {
    const a = await newProject('owner-a');
    const b = await newProject('owner-b');
    const q = await saved.create(a, 'mine', 'select 1');
    expect(await rejection(saved.update(b, q.id, { name: 'stolen' }))).toMatchObject({ status: 404, code: 'not_found' });
    expect(await rejection(saved.delete(b, q.id))).toMatchObject({ status: 404, code: 'not_found' });
    const renamed = await saved.update(a, q.id, { name: 'renamed', sql: 'select 2' });
    expect(renamed).toMatchObject({ id: q.id, name: 'renamed', sql: 'select 2' });
    expect(Date.parse(renamed.updatedAt)).toBeGreaterThanOrEqual(Date.parse(q.updatedAt));
    await saved.delete(a, q.id);
    expect(await saved.list(a)).toEqual([]);
  });
});

describe('history', () => {
  it('history keeps the newest 500 per project and leaves other projects alone', async () => {
    const a = await newProject('hist-a');
    const b = await newProject('hist-b');
    for (let i = 1; i <= 3; i++) await history.add(b, { ...run, sql: `select ${i}` });
    // 500 in one statement, then 3 more through add(): the oldest 3 go.
    await pool.query(
      `insert into query_history (project_id, sql, sql_truncated, read_only, status, duration_ms)
       select $1, 'select ' || g, false, false, 'ok', 1 from generate_series(1, 500) g order by g`,
      [a],
    );
    for (let i = 501; i <= 503; i++) await history.add(a, { ...run, sql: `select ${i}` });
    const { rows } = await pool.query<{ n: string; oldest: string }>(
      `select count(*) n, (array_agg(sql order by id))[1] oldest from query_history where project_id = $1`, [a],
    );
    expect(Number(rows[0]!.n)).toBe(HISTORY_KEEP);
    expect(rows[0]!.oldest).toBe('select 4');
    const pageB = await history.page(b, { limit: 50 });
    expect(pageB.entries.map((e) => e.sql)).toEqual(['select 3', 'select 2', 'select 1']);
    expect(pageB.nextBefore).toBeNull();
  });

  it('history pages newest first with before', async () => {
    const p = await newProject('hist-pages');
    for (let i = 1; i <= 5; i++) await history.add(p, { ...run, sql: `select ${i}` });
    const first = await history.page(p, { limit: 2 });
    expect(first.entries.map((e) => e.sql)).toEqual(['select 5', 'select 4']);
    expect(first.nextBefore).toBe(first.entries[1]!.id);
    const second = await history.page(p, { limit: 2, before: first.nextBefore! });
    expect(second.entries.map((e) => e.sql)).toEqual(['select 3', 'select 2']);
    const last = await history.page(p, { limit: 2, before: second.nextBefore! });
    expect(last.entries.map((e) => e.sql)).toEqual(['select 1']);
    expect(last.nextBefore).toBeNull();
    expect(last.entries[0]).toMatchObject({ readOnly: false, status: 'ok', rowCount: 1, durationMs: 3, error: null, sqlTruncated: false });
  });

  it('history cuts sql at 20,000 characters and marks it truncated', async () => {
    const p = await newProject('hist-long');
    await history.add(p, { ...run, sql: 'é'.repeat(HISTORY_SQL_CHARS + 50), status: 'error', error: 'x'.repeat(900) });
    const [e] = (await history.page(p, { limit: 1 })).entries;
    expect(e!.sql.length).toBe(HISTORY_SQL_CHARS);
    expect(e!.sqlTruncated).toBe(true);
    expect(e!.error!.length).toBe(500);
  });

  it('deleting the project removes its saved queries and history', async () => {
    const p = await newProject('cascade');
    await saved.create(p, 'q', 'select 1');
    await history.add(p, { ...run, sql: 'select 1' });
    await pool.query('delete from project where id = $1', [p]);
    const { rows } = await pool.query<{ s: string; h: string }>(
      `select (select count(*) from saved_query where project_id = $1) s, (select count(*) from query_history where project_id = $1) h`, [p],
    );
    expect(rows[0]).toEqual({ s: '0', h: '0' });
  });
});
