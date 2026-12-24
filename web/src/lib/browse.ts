import type { SqlSchemaTable, TableFilter, TableFilterOp, TableSort } from '@basalt/shared';
import { quoteIdent, sqlName } from './sql-text';

/** Rows on one page; the server's number too. */
export const PAGE_ROWS = 50;
/** The last page the server gives: it reads and drops every row before a page. */
const MAX_PAGE = 2000;

/** What a filter can ask, in menu order. */
export const FILTER_OPS: ReadonlyArray<{ op: TableFilterOp; label: string }> = [
  { op: 'eq', label: 'is' },
  { op: 'neq', label: 'is not' },
  { op: 'contains', label: 'contains' },
  { op: 'starts', label: 'starts with' },
  { op: 'gt', label: '>' },
  { op: 'gte', label: '≥' },
  { op: 'lt', label: '<' },
  { op: 'lte', label: '≤' },
  { op: 'null', label: 'is NULL' },
  { op: 'notnull', label: 'is not NULL' },
];

export const needsValue = (op: TableFilterOp): boolean => op !== 'null' && op !== 'notnull';

/** A filter as one short line: `status is paid`, `email is NULL`, `note is (empty)`. */
export function filterLabel(f: TableFilter): string {
  const op = FILTER_OPS.find((o) => o.op === f.op)!.label;
  return needsValue(f.op) ? `${f.column} ${op} ${f.value === '' ? '(empty)' : f.value}` : `${f.column} ${op}`;
}

/** What the address holds. The filters stay out of it: they can be someone's email, and addresses end up in histories. */
export interface TablesSearch { schema?: string; table?: string; page?: number; sort?: string; desc?: boolean }

/** Reads the address, dropping what makes no sense. */
export function readTablesSearch(raw: Record<string, unknown>): TablesSearch {
  const text = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : typeof v === 'number' || typeof v === 'boolean' ? String(v) : undefined);
  const table = text(raw.table);
  if (table === undefined) return {};
  const out: TablesSearch = { schema: text(raw.schema) ?? 'public', table };
  if (typeof raw.page === 'number' && Number.isInteger(raw.page) && raw.page > 1) out.page = Math.min(raw.page, MAX_PAGE);
  const sort = text(raw.sort);
  if (sort !== undefined) {
    out.sort = sort;
    if (raw.desc === true) out.desc = true;
  }
  return out;
}

/** A click on a column's header: ascending, then descending, then back to the table's own order. */
export function nextSort(sort: TableSort | null, column: string): TableSort | null {
  if (sort?.column !== column) return { column, desc: false };
  return sort.desc ? null : { column, desc: true };
}

const literal = (v: string): string => `'${v.replace(/'/g, "''")}'`;
/** `%`, `_` and `\` stand for themselves in a LIKE pattern. */
const pattern = (v: string): string => v.replace(/[\\%_]/g, (c) => `\\${c}`);
const COMPARE: Partial<Record<TableFilterOp, string>> = { eq: '=', neq: 'is distinct from', lt: '<', lte: '<=', gt: '>', gte: '>=' };

function condition(f: TableFilter): string {
  const col = quoteIdent(f.column);
  switch (f.op) {
    case 'null': return `${col} is null`;
    case 'notnull': return `${col} is not null`;
    case 'contains': return `${col}::text ilike ${literal(`%${pattern(f.value)}%`)}`;
    case 'starts': return `${col}::text ilike ${literal(`${pattern(f.value)}%`)}`;
    default: return `${col} ${COMPARE[f.op]!} ${literal(f.value)}`;
  }
}

/** The page being looked at, as a query to take further in the SQL editor. */
export function editorSql(
  table: Pick<SqlSchemaTable, 'schema' | 'name'>, view: { page: number; sort: TableSort | null; filters: TableFilter[]; keyColumns: string[] },
): string {
  const order = [
    ...(view.sort ? [`${quoteIdent(view.sort.column)}${view.sort.desc ? ' desc' : ''}`] : []),
    ...view.keyColumns.filter((k) => k !== view.sort?.column).map(quoteIdent),
  ];
  return [
    'select *',
    `from ${sqlName(table)}`,
    ...view.filters.map((f, i) => `${i === 0 ? 'where' : '  and'} ${condition(f)}`),
    ...(order.length > 0 ? [`order by ${order.join(', ')}`] : []),
    `limit ${PAGE_ROWS}${view.page > 1 ? ` offset ${(view.page - 1) * PAGE_ROWS}` : ''};`,
  ].join('\n');
}

/** "Rows 51–100", "Row 1"; what's below the grid says how many there are in all. */
export function rowsLabel(page: number, count: number): string {
  if (count === 0) return 'No rows';
  const first = (page - 1) * PAGE_ROWS + 1;
  return count === 1 ? `Row ${first.toLocaleString('en-US')}` : `Rows ${first.toLocaleString('en-US')}–${(first + count - 1).toLocaleString('en-US')}`;
}
