import { Readable } from 'node:stream';
import type pg from 'pg';
import Cursor from 'pg-cursor';
import type { SqlColumn } from '@basalt/shared';
import type { Config } from '../config.js';
import type { AnalyzedStatement } from './analyze.js';
import { connectAsProject, RAW_TEXT, type ProjectLogin } from './connect.js';
import { csvRow, jsonKeys } from './csv.js';

export const EXPORT_ROWS = 100_000;
export const EXPORT_BATCH = 1000;
const READ_LOCK_TIMEOUT_MS = 1000;

type Row = Array<string | null>;

/**
 * Streams up to EXPORT_ROWS rows of one statement as CSV or JSON, in a read-only transaction (plus savepoint) as the
 * project role. Resolves once the first batch is in, so a failing query rejects before any byte is sent. The session
 * ends when the stream ends or is destroyed. Column types are the type numbers: the export writes only names.
 */
export async function exportQuery(
  config: Config, login: ProjectLogin, statement: AnalyzedStatement, o: { format: 'csv' | 'json'; timeoutMs: number },
): Promise<{ stream: Readable; columns: SqlColumn[] }> {
  const client = await connectAsProject(config, login, {
    applicationName: 'basalt-sql-export', statementTimeoutMs: o.timeoutMs, lockTimeoutMs: READ_LOCK_TIMEOUT_MS,
  });
  let cursor: Cursor<Row> | null = null;
  let closed = false;
  const cleanup = async () => {
    if (closed) return;
    closed = true;
    if (cursor) await cursor.close().catch(() => {});
    await client.query('rollback').catch(() => {});
    await client.end().catch(() => {});
  };
  const read = (n: number) => new Promise<{ rows: Row[]; result: pg.QueryResult | undefined }>((resolve, reject) => {
    cursor!.read(n, (err, rows, result) => (err ? reject(err) : resolve({ rows, result })));
  });

  let first: { rows: Row[]; result: pg.QueryResult | undefined };
  try {
    await client.query('start transaction read only');
    await client.query('savepoint basalt_read_only');
    cursor = client.query(new Cursor<Row>(statement.text, [], { rowMode: 'array', types: RAW_TEXT }));
    first = await read(EXPORT_BATCH);
  } catch (e) {
    await cleanup();
    throw e;
  }
  const fields = first.result?.fields ?? [];
  const columns: SqlColumn[] = fields.map((f) => ({ name: f.name, type: String(f.dataTypeID) }));
  const keys = jsonKeys(columns.map((c) => c.name));

  async function* body(): AsyncGenerator<string> {
    try {
      let rows = first.rows;
      let sent = 0;
      yield o.format === 'csv' ? csvRow(columns.map((c) => c.name)) : '[';
      for (;;) {
        const take = rows.slice(0, EXPORT_ROWS - sent);
        if (take.length) {
          yield o.format === 'csv'
            ? take.map(csvRow).join('')
            : take.map((r, i) => `${sent === 0 && i === 0 ? '' : ','}${JSON.stringify(Object.fromEntries(keys.map((k, j) => [k, r[j] ?? null])))}`).join('');
          sent += take.length;
        }
        if (sent >= EXPORT_ROWS || rows.length < EXPORT_BATCH) break;
        rows = (await read(EXPORT_BATCH)).rows;
      }
      if (o.format === 'json') yield ']';
    } finally {
      await cleanup();
    }
  }
  const stream = Readable.from(body());
  // Given up before the first read, the generator never starts, so its `finally` never runs.
  stream.on('close', () => { void cleanup(); });
  return { stream, columns };
}
