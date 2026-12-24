import type { TableColumn, TableFilter, TableFilterOp, TableRowsRequest, TableRowsResult } from '@basalt/shared';
import type { Config } from '../config.js';
import { quoteIdent } from '../db/meta.js';
import { AppError } from '../errors.js';
import { extendedQuery, withReadOnlySession, type ProjectLogin } from './connect.js';
import { typeLabel } from './types.js';

export const PAGE_ROWS = 50;
/** Postgres reads and drops every row before a page, so far pages get slow: the last one ends here. */
export const MAX_PAGE = 100_000 / PAGE_ROWS;
/** A cell's text is cut by Postgres itself, so a page of huge values stays small. */
export const BROWSE_CELL_CHARS = 2000;
const BROWSE_TIMEOUT_MS = 15_000;

/** One column as the catalog has it; `key`: its place in the primary key. */
export interface CatalogColumn { name: string; type: string; key: number | null }

const COMPARE: Partial<Record<TableFilterOp, string>> = {
  eq: '=', neq: 'is distinct from', lt: '<', lte: '<=', gt: '>', gte: '>=',
};

/** `%`, `_` and `\` stand for themselves in a LIKE pattern. */
const literalPattern = (v: string): string => v.replace(/[\\%_]/g, (c) => `\\${c}`);

function condition(f: TableFilter, bind: (v: string) => string): string {
  const col = quoteIdent(f.column);
  if (f.op === 'null') return `${col} is null`;
  if (f.op === 'notnull') return `${col} is not null`;
  if (f.op === 'contains') return `${col}::pg_catalog.text ilike ${bind(`%${literalPattern(f.value)}%`)}`;
  if (f.op === 'starts') return `${col}::pg_catalog.text ilike ${bind(`${literalPattern(f.value)}%`)}`;
  // Untyped, so Postgres reads the value as the column's own type.
  return `${col} ${COMPARE[f.op]!} ${bind(f.value)}`;
}

/** The one SELECT behind a page. Names are quoted and must be the table's own columns; values are only ever parameters. */
export function buildBrowse(req: TableRowsRequest, columns: CatalogColumn[]): { text: string; values: string[] } {
  const known = new Set(columns.map((c) => c.name));
  const check = (name: string): void => {
    if (!known.has(name)) throw new AppError(400, 'column_unknown', `${req.name} has no column “${name}” any more. Refresh the page.`);
  };
  for (const f of req.filters) check(f.column);
  if (req.sort) check(req.sort.column);

  const values: string[] = [];
  const bind = (v: string): string => `$${values.push(v)}`;
  const cell = (c: CatalogColumn): string => (c.type === 'bytea'
    ? `pg_catalog.substring(${quoteIdent(c.name)}, 1, ${BROWSE_CELL_CHARS / 2})::pg_catalog.text`
    : `pg_catalog.left(${quoteIdent(c.name)}::pg_catalog.text, ${BROWSE_CELL_CHARS + 1})`);
  const where = req.filters.map((f) => condition(f, bind));
  const order = [
    ...(req.sort ? [`${quoteIdent(req.sort.column)}${req.sort.desc ? ' desc' : ''}`] : []),
    ...keyColumns(columns).filter((k) => k !== req.sort?.column).map(quoteIdent),
  ];
  return {
    // The alias keeps a column from being mistaken for one of the select list's own names in ORDER BY.
    text: [
      `select ${columns.length === 0 ? 'null' : columns.map((c, i) => `${cell(c)} as basalt_c${i}`).join(', ')}`,
      `from ${quoteIdent(req.schema)}.${quoteIdent(req.name)}`,
      ...(where.length > 0 ? [`where ${where.join(' and ')}`] : []),
      ...(order.length > 0 ? [`order by ${order.join(', ')}`] : []),
      `limit ${PAGE_ROWS + 1} offset ${(req.page - 1) * PAGE_ROWS}`,
    ].join('\n'),
    values,
  };
}

const keyColumns = (columns: CatalogColumn[]): string[] =>
  columns.filter((c) => c.key !== null).sort((a, b) => a.key! - b.key!).map((c) => c.name);

// As in schema.ts, every catalog object is schema-qualified: the project role controls its own search_path.
const COLUMNS = `
  select a.attname, pg_catalog.format_type(a.atttypid, NULL),
         (select pg_catalog.array_position(i.indkey::pg_catalog.int2[], a.attnum) from pg_catalog.pg_index i
          where i.indrelid operator(pg_catalog.=) c.oid and i.indisprimary)::pg_catalog.text
  from pg_catalog.pg_class c
  join pg_catalog.pg_namespace n on n.oid operator(pg_catalog.=) c.relnamespace
  left join pg_catalog.pg_attribute a on a.attrelid operator(pg_catalog.=) c.oid
    and a.attnum operator(pg_catalog.>) 0 and not a.attisdropped
  where n.nspname operator(pg_catalog.=) $1::pg_catalog.name and c.relname operator(pg_catalog.=) $2::pg_catalog.name
    and c.relkind operator(pg_catalog.=) any (array['r', 'p', 'v', 'm', 'f']::pg_catalog."char"[])
  order by a.attnum`;

/** One page of a table or view, read as the project's own role in a session that can't write. */
export async function browseTable(config: Config, login: ProjectLogin, req: TableRowsRequest, timeoutMs: number): Promise<TableRowsResult> {
  const limit = Math.min(timeoutMs, BROWSE_TIMEOUT_MS);
  return withReadOnlySession(config, login, { applicationName: 'basalt-tables', statementTimeoutMs: limit }, async (c) => {
    const found = await extendedQuery(c, COLUMNS, [req.schema, req.name]);
    if (found.length === 0) throw new AppError(404, 'not_found', `There’s no table named ${req.name} any more. Refresh the page.`);
    const columns = found.filter((r) => r[0] !== null).map(([name, type, key]): CatalogColumn => ({ name: name!, type: type!, key: key === null ? null : Number(key) }));
    const { text, values } = buildBrowse(req, columns);
    let rows: Array<Array<string | null>>;
    try {
      rows = await extendedQuery(c, text, values, PAGE_ROWS + 1);
    } catch (e) {
      throw browseError(e, req, columns, limit);
    }
    let cellsCut = false;
    const shown = rows.slice(0, PAGE_ROWS).map((row) => (columns.length === 0 ? [] : row.map((v, i) => {
      if (v === null) return null;
      // "\x" and two digits a byte: a cut bytea is exactly this long.
      if (columns[i]!.type === 'bytea') {
        if (v.length === BROWSE_CELL_CHARS + 2) cellsCut = true;
        return v;
      }
      if (v.length <= BROWSE_CELL_CHARS) return v;
      cellsCut = true;
      return v.slice(0, /[\uD800-\uDBFF]/.test(v[BROWSE_CELL_CHARS - 1]!) ? BROWSE_CELL_CHARS - 1 : BROWSE_CELL_CHARS);
    })));
    return {
      columns: columns.map((col): TableColumn => ({ name: col.name, type: typeLabel(col.type), primaryKey: col.key !== null })),
      rows: shown, cellsCut, hasMore: rows.length > PAGE_ROWS && req.page < MAX_PAGE, atLimit: rows.length > PAGE_ROWS && req.page >= MAX_PAGE,
      keyColumns: keyColumns(columns),
    };
  });
}

/** What Postgres refused, in words that say what to change. Anything unexpected is passed on. */
function browseError(e: unknown, req: TableRowsRequest, columns: CatalogColumn[], limitMs: number): unknown {
  const { code, message } = e as { code?: unknown; message?: string };
  if (typeof code !== 'string') return e;
  // Class 22: a value that can't be read as the column's type (or that a view's own expression can't handle).
  if (code.startsWith('22') && req.filters.length > 0) return new AppError(400, 'filter_invalid', `Postgres can’t use that filter value: ${message}`);
  if ((code === '42883' || code === '42804') && (req.filters.length > 0 || req.sort)) {
    const types = [...new Set([...req.filters.map((f) => f.column), ...(req.sort ? [req.sort.column] : [])])]
      .map((n) => `${n} is ${typeLabel(columns.find((c) => c.name === n)?.type ?? '')}`).join(', ');
    return new AppError(400, 'filter_invalid', `Postgres can’t compare or sort these columns that way (${types}). Try “contains”.`);
  }
  if (code === '57014') return new AppError(409, 'too_slow', `This took longer than ${Math.round(limitMs / 1000)} s, so it was stopped. Add a filter, or sort by another column.`);
  if (code === '55P03') return new AppError(409, 'locked', `${req.name} is locked by another session right now. Try again in a moment.`);
  if (code === '42501') return new AppError(409, 'not_allowed', `The project’s user may not read this: ${message}`);
  return new AppError(502, 'browse_failed', `Couldn’t read the rows: ${message}`);
}
