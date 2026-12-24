import type { GuardHit, SqlColumn, SqlError, SqlHistoryEntry, SqlRunResult, SqlSchemaTable, SqlStatementResult } from '@basalt/shared';

/** What Run sends: the selection when there is one, else the whole editor. `base` is where it starts in the editor. */
export function runText(doc: string, sel: { from: number; to: number }): { text: string; base: number } {
  const from = Math.min(sel.from, sel.to);
  const to = Math.max(sel.from, sel.to);
  return from === to ? { text: doc, base: 0 } : { text: doc.slice(from, to), base: from };
}

/** 1-based line and column of an offset (UTF-16) in the text. */
export function lineCol(text: string, offset: number): { line: number; col: number } {
  const before = text.slice(0, Math.max(0, offset));
  const lines = before.split('\n');
  return { line: lines.length, col: lines[lines.length - 1]!.length + 1 };
}

// The same rules as the server's export (shared/fixtures/csv-cases.json).
function csvField(v: string | null): string {
  if (v === null) return '';
  if (v === '') return '""';
  return /[",\r\n]|^ | $/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}
const csvRow = (values: Array<string | null>) => `${values.map(csvField).join(',')}\r\n`;

export function toCsv(columns: SqlColumn[], rows: Array<Array<string | null>>): string {
  return csvRow(columns.map((c) => c.name)) + rows.map(csvRow).join('');
}

/** Column names as JSON keys: a repeated name gets _2, _3, … in order. */
function jsonKeys(columns: SqlColumn[]): string[] {
  const seen = new Map<string, number>();
  return columns.map((c) => {
    const n = (seen.get(c.name) ?? 0) + 1;
    seen.set(c.name, n);
    return n === 1 ? c.name : `${c.name}_${n}`;
  });
}

export function toJson(columns: SqlColumn[], rows: Array<Array<string | null>>): string {
  const keys = jsonKeys(columns);
  return JSON.stringify(rows.map((r) => Object.fromEntries(keys.map((k, i) => [k, r[i] ?? null]))), null, 2);
}

/** The count cap the guard uses (100,001 means "more than 100,000"). */
const COUNT_CAP = 100_001;
const oneDecimal = (n: number) => (Math.round(n * 10) / 10).toString();

/** 912, 1.5k, 48k, 3.4M; the guard's cap reads "100,000+". */
export function compactCount(n: number): string {
  if (n === COUNT_CAP) return '100,000+';
  if (n < 1000) return String(n);
  if (n < 10_000) return `${oneDecimal(n / 1000)}k`;
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  if (n < 10_000_000) return `${oneDecimal(n / 1_000_000)}M`;
  return `${Math.round(n / 1_000_000)}M`;
}

/** The guard's headline for one hit (mockup 05 §4). */
export function guardTitle(h: GuardHit): string {
  switch (h.kind) {
    case 'delete_all': return `This query deletes every row in ${h.target ?? 'the table'}`;
    case 'update_all': return `This query changes every row in ${h.target ?? 'the table'}`;
    case 'truncate': return `This query empties ${h.target ?? 'a table'}`;
    case 'drop': return `This query drops the ${h.objectType ?? 'object'} ${h.target ?? ''}`.trimEnd();
    case 'drop_column': return `This query drops the column ${h.target ?? ''}`.trimEnd();
    case 'unreadable': return "Basaltdb can't check this query";
  }
}

export function guardHeadline(hits: GuardHit[]): string {
  return hits.length === 1 ? guardTitle(hits[0]!) : `This query could remove data in ${hits.length} places`;
}

/** A guard's row estimate in full: "1,204,332", "100,000+" at the cap, "—" when unknown. */
export function estimateLabel(n: number | null): string {
  if (n === null) return '—';
  return n === COUNT_CAP ? '100,000+' : n.toLocaleString('en-US');
}

export function guardReason(h: GuardHit): string {
  switch (h.kind) {
    case 'delete_all': return "It's a DELETE with no WHERE, so nothing limits what it removes.";
    case 'update_all': return "It's an UPDATE with no WHERE, so every row gets the new values.";
    case 'truncate': return 'TRUNCATE removes every row at once.';
    case 'drop': return 'Dropping it removes it and everything in it.';
    case 'drop_column': return 'Every value in that column is lost.';
    case 'unreadable': return "Its checker couldn't read it: the syntax may be too new, or the query too deeply nested. So it can't tell whether the query removes data.";
  }
}

function rowsLabel(verb: string, estimate: number | null): string {
  if (estimate === null) return `${verb} all rows`;
  return `${verb} ${compactCount(estimate)} ${estimate === 1 ? 'row' : 'rows'}`;
}

/** The guard dialog's run button: what one hit does, or "Run anyway" for several or an unreadable query. */
export function guardActionLabel(hits: GuardHit[]): string {
  if (hits.length !== 1) return 'Run anyway';
  const h = hits[0]!;
  switch (h.kind) {
    case 'delete_all': return rowsLabel('Delete', h.estimate);
    case 'update_all': return rowsLabel('Update', h.estimate);
    case 'truncate': return `Empty ${h.target ?? 'table'}`;
    case 'drop': return `Drop ${h.objectType ?? 'object'}`;
    case 'drop_column': return 'Drop column';
    case 'unreadable': return 'Run anyway';
  }
}

/** 38 ms, 0.4 s, 12.3 s, 1:05: milliseconds below a tenth of a second. */
export function durationLabel(ms: number): string {
  if (ms < 100) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${oneDecimal(ms / 1000)} s`;
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`;
}

/** The query on one line, whitespace collapsed, cut to `max` characters with "…". */
export function firstLine(sql: string, max = 120): string {
  const flat = sql.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max - 1).join('')}…`;
}

/** Types whose values line up on the right in the grid. */
export function isNumericType(type: string): boolean {
  return /^(int|bigint|smallint|numeric|real|float\d*|money)$/.test(type);
}

type TableRef = Pick<SqlSchemaTable, 'schema' | 'name'>;

/** A table as people name it: `orders`, or `billing.invoices` outside `public`. */
export function tableLabel(t: TableRef): string {
  return t.schema === 'public' ? t.name : `${t.schema}.${t.name}`;
}

/** PostgreSQL's reserved words: as a bare table name these are syntax errors. */
const RESERVED = new Set((
  'all analyse analyze and any array as asc asymmetric authorization binary both case cast check collate collation column '
  + 'concurrently constraint create cross current_catalog current_date current_role current_schema current_time current_timestamp '
  + 'current_user default deferrable desc distinct do else end except false fetch for foreign freeze from full grant group having '
  + 'ilike in initially inner intersect into is isnull join lateral leading left like limit localtime localtimestamp natural not '
  + 'notnull null offset on only or order outer overlaps placing primary references returning right select session_user similar '
  + 'some symmetric system_user table tablesample then to trailing true union unique user using variadic verbose when where window with'
).split(' '));
/** A name as Postgres reads it back: quoted only where it has to be. */
export const quoteIdent = (name: string): string => (/^[a-z_][a-z0-9_$]*$/.test(name) && !RESERVED.has(name) ? name : `"${name.replace(/"/g, '""')}"`);

/** The same table as valid SQL, quoted only where Postgres needs it. */
export function sqlName(t: TableRef): string {
  return t.schema === 'public' ? quoteIdent(t.name) : `${quoteIdent(t.schema)}.${quoteIdent(t.name)}`;
}

const DDL = /^\s*(?:create|alter|drop)\s+(?:or\s+replace\s+)?(?:(?:global|local|temp|temporary|unlogged|unique|recursive|trusted|procedural|constraint)\s+)*(materialized\s+view|foreign\s+(?:table|data)|event\s+trigger|access\s+method|text\s+search|user\s+mapping|\w+)/i;

/** One statement's chip: `SELECT 7`, `INSERT 120`, `CREATE TABLE ✓`. Postgres's tag says only CREATE, so the text names the object. */
export function statementLabel(runTextSent: string, s: SqlStatementResult): string {
  const text = runTextSent.slice(s.offset, s.offset + s.length);
  const command = (s.command ?? /^\s*(\w+)/.exec(text)?.[1] ?? 'Done').toUpperCase();
  if (command === 'CREATE' || command === 'ALTER' || command === 'DROP') {
    const object = DDL.exec(text)?.[1]?.replace(/\s+/g, ' ').toUpperCase();
    return `${object ? `${command} ${object}` : command} ✓`;
  }
  return s.rowCount === null ? `${command} ✓` : `${command} ${s.rowCount.toLocaleString('en-US')}`;
}

const count = (n: number, noun: string) => `${n.toLocaleString('en-US')} ${noun}${n === 1 ? '' : 's'}`;

/** The line above a result: what came back (or what changed) and how long it took. */
export function resultMeta(r: SqlRunResult): string {
  const took = durationLabel(r.durationMs);
  if (r.status === 'cancelled') return `Cancelled · ${took}`;
  if (r.status === 'timeout') return `Stopped · ${took}`;
  if (r.status === 'error') return `Failed · ${took}`;
  if (r.rows) return `${r.rows.truncated ? `First ${count(r.rows.rows.length, 'row')}` : count(r.rows.rows.length, 'row')} · ${took}`;
  const changed = r.statements[r.statements.length - 1]?.rowCount ?? null;
  return `${changed === null ? 'Done' : `${count(changed, 'row')} affected`} · ${took}`;
}

/**
 * Where Copy and Export take the rows from: the grid when it holds all of them whole, else the query read again on the
 * server, which only works for a single SELECT. `note` says when what comes out isn't simply what the grid shows.
 */
export function exportPlan(r: SqlRunResult): { from: 'grid' | 'server'; note: string | null } {
  if (!r.rows || (!r.rows.truncated && !r.rows.cellsCut)) return { from: 'grid', note: null };
  if (r.exportable) return { from: 'server', note: r.rows.truncated ? 'Exports up to 100,000 rows.' : null };
  if (r.rows.truncated) {
    return { from: 'grid', note: `Exports the first ${count(r.rows.rows.length, 'row')}. Run the SELECT on its own to export more.` };
  }
  return { from: 'grid', note: 'Exports long values cut at 10,000 characters. Run the SELECT on its own to export them whole.' };
}

/** A past run's result column and its mark (mockup 05 §3); `outcome` is the mark in words. */
export function historyCell(e: SqlHistoryEntry): { text: string; mark: '✓' | '✕' | '■'; outcome: string } {
  const took = durationLabel(e.durationMs);
  switch (e.status) {
    case 'ok': return { text: e.rowCount === null ? took : `${count(e.rowCount, 'row')} · ${took}`, mark: '✓', outcome: 'Succeeded' };
    case 'error': return { text: took, mark: '✕', outcome: 'Failed' };
    case 'cancelled': return { text: 'Cancelled', mark: '■', outcome: 'Cancelled' };
    case 'timeout': return { text: 'Stopped (time limit)', mark: '■', outcome: 'Stopped' };
  }
}

/** The name Save starts with: the tab's own, unless nobody gave it one. */
export function suggestedName(title: string): string {
  return /^Untitled \d+$/.test(title) ? '' : title;
}

const TRANSACTION_TAGS = new Set(['BEGIN', 'START', 'COMMIT', 'ROLLBACK', 'SAVEPOINT', 'RELEASE', 'PREPARE']);

/** Where a run stopped and what became of its changes. Someone decides from this whether to run it again. */
export function runNote(r: SqlRunResult, readOnly: boolean): string | null {
  if (!r.error) return r.rolledBack ? 'The transaction still open at the end was rolled back.' : null;
  if (r.error.statementIndex === null || r.statementCount < 2) return null;
  const where = `Statement ${r.error.statementIndex + 1} of ${r.statementCount}`;
  if (readOnly) return where;
  const ownTransactions = r.statements.some((s) => s.command !== null && TRANSACTION_TAGS.has(s.command));
  if (r.rolledBack) return `${where} · ${ownTransactions ? 'what ran after the last BEGIN was rolled back' : 'nothing in this run was kept'}`;
  return `${where} · statements before it may have been kept`;
}

/** An error's title and the lines under it. `firstLine` is the editor line the sent text starts on. */
export function errorText(e: SqlError, sent: string, firstLine: number): { title: string; lines: string[] } {
  const refused = e.kind === 'read_only' ? /^cannot execute (.+) in a read-only transaction$/.exec(e.detail ?? '')?.[1] : undefined;
  if (refused !== undefined) {
    return { title: e.message, lines: [`${refused} can't run in a read-only tab. Switch it to Read & write to change data.`] };
  }
  const title = e.position === null ? e.message : `Line ${firstLine + lineCol(sent, e.position).line - 1}: ${e.message}`;
  const lines = [e.detail, e.hint === null ? null : `Hint: ${e.hint}`].filter((x): x is string => x !== null);
  return { title, lines };
}
