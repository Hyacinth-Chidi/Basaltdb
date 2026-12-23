import type pg from 'pg';
import type { SavedQuery, SqlHistoryEntry, SqlHistoryPage, SqlRunStatus } from '@basalt/shared';
import { AppError } from '../errors.js';

export const SAVED_QUERY_LIMIT = 200;
export const HISTORY_KEEP = 500;
export const HISTORY_SQL_CHARS = 20_000;
export const HISTORY_ERROR_CHARS = 500;

interface SavedRow { id: number; name: string; sql: string; created_at: Date; updated_at: Date }

const toSaved = (r: SavedRow): SavedQuery => ({
  id: r.id, name: r.name, sql: r.sql, createdAt: r.created_at.toISOString(), updatedAt: r.updated_at.toISOString(),
});

const nameTaken = (name: string) => new AppError(409, 'name_taken', `A saved query named “${name}” already exists.`);
const notFound = () => new AppError(404, 'not_found', 'That saved query isn’t there.');

/** Postgres unique_violation: the (project_id, name) constraint. */
const isUniqueViolation = (e: unknown) => (e as { code?: string }).code === '23505';

/** Code points, so a cut never splits a surrogate pair. */
function cutChars(text: string, max: number): { text: string; cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const chars = Array.from(text);
  if (chars.length <= max) return { text, cut: false };
  return { text: chars.slice(0, max).join(''), cut: true };
}

export class SavedQueryRepo {
  constructor(private readonly meta: pg.Pool) {}

  async list(projectId: number): Promise<SavedQuery[]> {
    const { rows } = await this.meta.query<SavedRow>(
      'select id, name, sql, created_at, updated_at from saved_query where project_id = $1 order by lower(name), name', [projectId],
    );
    return rows.map(toSaved);
  }

  async create(projectId: number, name: string, sql: string): Promise<SavedQuery> {
    const client = await this.meta.connect();
    try {
      await client.query('begin');
      // One saved-query writer per project at a time, so the count check and the insert can't race.
      await client.query('select 1 from project where id = $1 for update', [projectId]);
      const { rows: [count] } = await client.query<{ n: string }>('select count(*) n from saved_query where project_id = $1', [projectId]);
      if (Number(count!.n) >= SAVED_QUERY_LIMIT) throw new AppError(409, 'too_many', `This project already has ${SAVED_QUERY_LIMIT} saved queries.`);
      const { rows } = await client.query<SavedRow>(
        `insert into saved_query (project_id, name, sql) values ($1, $2, $3) returning id, name, sql, created_at, updated_at`,
        [projectId, name, sql],
      );
      await client.query('commit');
      return toSaved(rows[0]!);
    } catch (e) {
      await client.query('rollback').catch(() => {});
      if (isUniqueViolation(e)) throw nameTaken(name);
      throw e;
    } finally {
      client.release();
    }
  }

  async update(projectId: number, id: number, patch: { name?: string; sql?: string }): Promise<SavedQuery> {
    try {
      const { rows } = await this.meta.query<SavedRow>(
        `update saved_query set name = coalesce($3, name), sql = coalesce($4, sql), updated_at = now()
         where id = $2 and project_id = $1 returning id, name, sql, created_at, updated_at`,
        [projectId, id, patch.name ?? null, patch.sql ?? null],
      );
      if (!rows[0]) throw notFound();
      return toSaved(rows[0]);
    } catch (e) {
      if (isUniqueViolation(e)) throw nameTaken(patch.name ?? '');
      throw e;
    }
  }

  async delete(projectId: number, id: number): Promise<void> {
    const { rowCount } = await this.meta.query('delete from saved_query where id = $2 and project_id = $1', [projectId, id]);
    if (!rowCount) throw notFound();
  }
}

interface HistoryRow {
  id: string; sql: string; sql_truncated: boolean; read_only: boolean; status: SqlRunStatus; row_count: string | null;
  duration_ms: number; error: string | null; ran_at: Date;
}

export interface HistoryInput { sql: string; readOnly: boolean; status: SqlRunStatus; rowCount: number | null; durationMs: number; error: string | null }

export class QueryHistoryRepo {
  constructor(private readonly meta: pg.Pool) {}

  /** Adds a run, then keeps only the project's newest HISTORY_KEEP, in one transaction. */
  async add(projectId: number, e: HistoryInput): Promise<void> {
    const sql = cutChars(e.sql, HISTORY_SQL_CHARS);
    const error = e.error === null ? null : cutChars(e.error, HISTORY_ERROR_CHARS).text;
    const client = await this.meta.connect();
    try {
      await client.query('begin');
      await client.query(
        `insert into query_history (project_id, sql, sql_truncated, read_only, status, row_count, duration_ms, error)
         values ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [projectId, sql.text, sql.cut, e.readOnly, e.status, e.rowCount, Math.round(e.durationMs), error],
      );
      await client.query(
        `delete from query_history where project_id = $1 and id < (
           select id from query_history where project_id = $1 order by id desc offset $2 - 1 limit 1)`,
        [projectId, HISTORY_KEEP],
      );
      await client.query('commit');
    } catch (err) {
      await client.query('rollback').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /** Newest first; `before` is the id the previous page's `nextBefore` gave. */
  async page(projectId: number, o: { before?: number; limit: number }): Promise<SqlHistoryPage> {
    const { rows } = await this.meta.query<HistoryRow>(
      `select id, sql, sql_truncated, read_only, status, row_count, duration_ms, error, ran_at from query_history
       where project_id = $1 and ($2::bigint is null or id < $2) order by id desc limit $3`,
      [projectId, o.before ?? null, o.limit + 1],
    );
    const more = rows.length > o.limit;
    const entries: SqlHistoryEntry[] = rows.slice(0, o.limit).map((r) => ({
      id: Number(r.id), sql: r.sql, sqlTruncated: r.sql_truncated, readOnly: r.read_only, status: r.status,
      rowCount: r.row_count === null ? null : Number(r.row_count), durationMs: r.duration_ms, error: r.error,
      ranAt: r.ran_at.toISOString(),
    }));
    return { entries, nextBefore: more ? entries[entries.length - 1]!.id : null };
  }
}
