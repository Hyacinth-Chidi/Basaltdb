import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import type pg from 'pg';
import type { SqlColumn } from '@basalt/shared';
import type { Config } from '../config.js';
import type { AnalyzedStatement } from './analyze.js';
import { connectAsProject, rowChars, type ProjectLogin } from './connect.js';
import { csvRow, jsonKeys } from './csv.js';
import { queryRows, wireOf, type RawRow, type RowsField } from './rows-query.js';

export const EXPORT_ROWS = 100_000;
/** The longest one download may take: it keeps a transaction open, which holds back cleaning up in the live database. */
export const EXPORT_MAX_MS = 10 * 60_000;
const READ_LOCK_TIMEOUT_MS = 1000;
const FETCH_ROWS = 1000;
/** The first FETCH is small: how wide the rows are isn't known yet. */
const FIRST_FETCH = 20;
/** Rows waiting for the reader, in characters: past this Postgres is made to wait too. */
const BUFFER_CHARS = 4_000_000;
/** Rows go out in pieces of about this many characters. */
const PIECE_CHARS = 64_000;

const DECLARE = 'declare basalt_export no scroll cursor for ';

/**
 * Streams up to EXPORT_ROWS rows of one statement as CSV or JSON, in a read-only transaction (plus savepoint) as the
 * project role. Resolves once the first row is in, so a failing query rejects before any byte is sent. The session
 * ends when the stream ends or is destroyed. Column types are the type numbers: the export writes only names.
 *
 * Rows come through a cursor, a FETCH at a time: Postgres's own time limit counts each FETCH afresh, so a slow
 * download can't use it up, and `timeoutMs` counts the time spent waiting for Postgres over the whole export.
 */
export async function exportQuery(
  config: Config, login: ProjectLogin, statement: Pick<AnalyzedStatement, 'text'>, o: { format: 'csv' | 'json'; timeoutMs: number; maxMs?: number },
): Promise<{ stream: Readable; columns: SqlColumn[] }> {
  const client = await connectAsProject(config, login, {
    applicationName: 'basalt-sql-export', statementTimeoutMs: o.timeoutMs, lockTimeoutMs: READ_LOCK_TIMEOUT_MS,
  });
  // Ending the session rolls its transaction back, whatever state it is in. A socket still held back never says it closed.
  const cleanup = () => {
    wireOf(client).stream.resume();
    return client.end().catch(() => {});
  };

  let fields: RowsField[] = [];
  const rows = readRows(client, o.timeoutMs, (f) => { fields = f; });
  let first: IteratorResult<RawRow>;
  try {
    await client.query('start transaction read only');
    await client.query('savepoint basalt_read_only');
    // All the rows are wanted, not the first few quickly, which is what Postgres plans a cursor for.
    await client.query('set local cursor_tuple_fraction = 1');
    await declare(client, statement.text);
    first = await rows.next();
  } catch (e) {
    await cleanup();
    throw e;
  }
  const columns: SqlColumn[] = fields.map((f) => ({ name: f.name, type: String(f.dataTypeID) }));
  const keys = jsonKeys(columns.map((c) => c.name));
  const json = (r: RawRow) => JSON.stringify(Object.fromEntries(keys.map((k, j) => [k, r[j] ?? null])));

  async function* body(): AsyncGenerator<string> {
    let piece = o.format === 'csv' ? csvRow(columns.map((c) => c.name)) : '[';
    let sent = 0;
    for (let row = first; !row.done; row = await rows.next()) {
      piece += o.format === 'csv' ? csvRow(row.value) : `${sent === 0 ? '' : ','}${json(row.value)}`;
      if (piece.length >= PIECE_CHARS) {
        yield piece;
        piece = '';
      }
      if (++sent >= EXPORT_ROWS) break;
    }
    yield o.format === 'json' ? `${piece}]` : piece;
  }
  // One piece ahead of the reader, not the usual 16: a piece can be a whole wide row.
  const stream = Readable.from(body(), { highWaterMark: 1 });
  const maxMs = o.maxMs ?? EXPORT_MAX_MS;
  const timer = setTimeout(() => stream.destroy(new Error(`The download took longer than ${Math.round(maxMs / 60_000)} minutes.`)), maxMs);
  // On every way out, also when it is given up before the first read and the generator never starts.
  stream.on('close', () => {
    clearTimeout(timer);
    void cleanup();
  });
  return { stream, columns };
}

/** Opens the cursor; an error's position is given in the statement, as if it ran by itself. */
async function declare(client: pg.Client, text: string): Promise<void> {
  try {
    await queryRows(client, DECLARE + text, [], { onRow: () => {}, next: () => 1 });
  } catch (e) {
    const err = e as { position?: string };
    const at = Number(err.position) - DECLARE.length;
    if (at > 0) err.position = String(at);
    throw e;
  }
}

/** The cursor's rows, one at a time. While BUFFER_CHARS of them wait to be taken, nothing more is read from Postgres. */
async function* readRows(client: pg.Client, timeoutMs: number, onFields: (f: RowsField[]) => void): AsyncGenerator<RawRow, undefined> {
  const { stream } = wireOf(client);
  let waited = 0;
  let widest = 0;
  for (;;) {
    // Fewer rows at a time when they are wide, so one FETCH is not a long download of its own.
    const want = widest === 0 ? FIRST_FETCH : Math.max(1, Math.min(FETCH_ROWS, Math.floor(BUFFER_CHARS / widest)));
    let queue: RawRow[] = [];
    let chars = 0;
    let got = 0;
    let ended = false;
    let failure: unknown = null;
    let wake = () => {};
    void queryRows(client, `fetch forward ${want} from basalt_export`, [], {
      onFields,
      onRow: (row) => {
        const n = rowChars(row);
        widest = Math.max(widest, n, 1);
        chars += n;
        got++;
        queue.push(row);
        if (chars > BUFFER_CHARS) stream.pause();
        wake();
      },
      next: () => want + 1,
    }).catch((e: unknown) => { failure = e; }).finally(() => { ended = true; wake(); });

    for (;;) {
      if (queue.length === 0 && !ended) {
        const since = performance.now();
        await new Promise<void>((resolve) => { wake = resolve; });
        waited += performance.now() - since;
      }
      const ready = queue;
      queue = [];
      chars = 0;
      stream.resume();
      for (let i = 0; i < ready.length; i++) {
        const row = ready[i]!;
        ready[i] = [];                      // let go of a wide row as soon as it is handed over
        yield row;
      }
      if (ended && queue.length === 0) break;
      if (waited > timeoutMs) throw new Error(`The export stopped at the project's query time limit, ${Math.round(timeoutMs / 1000)} s.`);
    }
    if (failure !== null) throw failure;
    if (got < want) return undefined;
  }
}
