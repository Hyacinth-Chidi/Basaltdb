import type { ProjectDetail, SqlSchemaTable, TableFilter, TableSort } from '@basalt/shared';
import { useNavigate, useParams, useSearch } from '@tanstack/react-router';
import { ChevronLeft, ChevronRight, KeyRound, RefreshCw, SquareTerminal, Table2 } from 'lucide-react';
import { useState } from 'react';
import { useProject, useSqlSchema, useTableRows } from '../../api/queries';
import { EnterPasswordDialog } from '../../components/projects/EnterPasswordDialog';
import { messageOf } from '../../components/sql/message';
import { ResultsGrid } from '../../components/sql/ResultsGrid';
import { FilterRow } from '../../components/tables/FilterRow';
import { TableList } from '../../components/tables/TableList';
import { Button, EmptyState, toast } from '../../components/ui';
import { cx } from '../../components/ui/cx';
import { editorSql, nextSort, PAGE_ROWS, rowsLabel, type TablesSearch } from '../../lib/browse';
import { loadTabs, MAX_TABS, newTab, saveTabs } from '../../lib/sql-tabs';
import { compactCount, tableLabel } from '../../lib/sql-text';

/** Tables: a project's rows to look through, read as its own user. Changing them is the SQL editor's job. */
export function TablesPage() {
  const { name } = useParams({ strict: false }) as { name: string };
  const project = useProject(name).data;
  const [entering, setEntering] = useState(false);
  if (!project) return null;
  if (project.source === 'adopted' && !project.passwordKnown) {
    return (
      <div className="p-6">
        <h1 className="sr-only">Tables</h1>
        <EmptyState
          icon={KeyRound}
          title="Basaltdb needs this database’s password"
          body={<>Tables are read as <span className="font-mono">{project.roleName}</span>, the user your app connects as.</>}
          action={
            <Button variant="primary" onClick={() => setEntering(true)}>
              Enter password
            </Button>
          }
        />
        {entering && <EnterPasswordDialog project={project} onClose={() => setEntering(false)} />}
      </div>
    );
  }
  return <TablesBrowser project={project} />;
}

function TablesBrowser({ project }: { project: ProjectDetail }) {
  const navigate = useNavigate();
  const search: TablesSearch = useSearch({ from: '/app/projects/$name/tables' });
  const schema = useSqlSchema(project.name);
  const table = search.table === undefined ? null : (schema.data?.tables.find((t) => t.schema === search.schema && t.name === search.table) ?? null);

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[228px_minmax(0,1fr)]">
      <h1 className="sr-only">Tables</h1>
      <TableList
        schema={schema.data}
        error={schema.data === undefined && schema.error ? messageOf(schema.error) : null}
        refreshing={schema.isFetching}
        onRefresh={() => void schema.refetch()}
        selected={table}
        onSelect={(t) => void navigate({ to: '/projects/$name/tables', params: { name: project.name }, search: { schema: t.schema, table: t.name } })}
      />
      {table !== null ? (
        // Its own state per table: one table's filters mean nothing on the next.
        <TableRows key={`${table.schema}.${table.name}`} project={project} table={table} search={search} />
      ) : (
        <div className="p-6">
          {schema.data !== undefined && (
            <EmptyState
              icon={Table2}
              title={search.table !== undefined ? 'Table not found' : schema.data.tables.length === 0 ? 'No tables yet' : 'Pick a table'}
              body={
                search.table !== undefined
                  ? `There’s no ${tableLabel({ schema: search.schema ?? 'public', name: search.table })} in this database. It may have been renamed or dropped.`
                  : schema.data.tables.length === 0
                    ? 'Tables your app or the SQL editor creates show up here.'
                    : 'Its rows show here, 50 at a time. Nothing on this page can change them.'
              }
            />
          )}
        </div>
      )}
    </div>
  );
}

function TableRows({ project, table, search }: { project: ProjectDetail; table: SqlSchemaTable; search: TablesSearch }) {
  const navigate = useNavigate();
  const [filters, setFilters] = useState<TableFilter[]>([]);
  const page = search.page ?? 1;
  // An old address can name a column that is gone.
  const sort: TableSort | null = search.sort !== undefined && table.columns.some((c) => c.name === search.sort) ? { column: search.sort, desc: search.desc === true } : null;
  const rows = useTableRows(project.name, { schema: table.schema, name: table.name, page, sort, filters });
  const data = rows.data;

  function show(next: { page?: number; sort?: TableSort | null }, replace = false): void {
    const order = next.sort === undefined ? sort : next.sort;
    const at = next.page ?? 1;
    void navigate({
      to: '/projects/$name/tables',
      params: { name: project.name },
      search: {
        schema: table.schema, table: table.name,
        ...(at > 1 ? { page: at } : {}),
        ...(order ? { sort: order.column, ...(order.desc ? { desc: true } : {}) } : {}),
      },
      replace,
    });
  }

  function filter(next: TableFilter[]): void {
    setFilters(next);
    if (page > 1) show({ page: 1 }, true);
  }

  function openInEditor(): void {
    const tabs = loadTabs(project.name, localStorage, project.limitedReason !== null);
    const sql = editorSql(table, { page, sort, filters, keyColumns: data?.keyColumns ?? [] });
    const after = newTab(tabs, { title: table.name, sql, readOnly: true });
    if (after === tabs) toast(`At most ${MAX_TABS} open queries. Close one in the SQL Editor first.`);
    else if (!saveTabs(project.name, after, localStorage)) toast('Couldn’t open it: this browser’s storage is full or blocked.');
    else void navigate({ to: '/projects/$name/sql', params: { name: project.name } });
  }

  const notes = [
    data?.atLimit ? 'Pages stop at row 100,000. Add a filter to see others.' : null,
    data && data.keyColumns.length === 0 && sort === null && (data.hasMore || page > 1) ? 'No primary key, so rows can move between pages. Sort by a column.' : null,
    data?.cellsCut ? 'Values are cut at 2,000 characters.' : null,
  ].filter((n): n is string => n !== null);

  return (
    <section aria-label={tableLabel(table)} className="flex min-h-0 min-w-0 flex-col">
      <div className="flex items-center gap-2.5 border-b border-border px-3.5 py-2">
        <h2 className="truncate font-mono text-base font-semibold text-strong">{tableLabel(table)}</h2>
        {table.rowEstimate !== null && <span className="shrink-0 text-sm text-muted">about {compactCount(table.rowEstimate)} rows</span>}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="sm" onClick={() => void rows.refetch()} disabled={rows.isFetching}>
            <RefreshCw className={cx('size-3.5', rows.isFetching && 'animate-spin')} aria-hidden="true" />
            Refresh
          </Button>
          <Button variant="secondary" size="sm" onClick={openInEditor}>
            <SquareTerminal className="size-3.5" aria-hidden="true" />
            Open in SQL Editor
          </Button>
        </div>
      </div>
      <FilterRow columns={table.columns} filters={filters} onChange={filter} />
      {rows.error ? (
        <div className="flex-1 p-3.5">
          <p role="alert" className="text-md text-danger-soft">
            {messageOf(rows.error)}
          </p>
        </div>
      ) : data === undefined ? (
        <p role="status" className="flex-1 p-3.5 text-md text-muted">
          Loading rows…
        </p>
      ) : (
        <div className={cx('min-h-0 flex-1 overflow-auto transition-opacity duration-150', rows.isPlaceholderData && 'opacity-55')} aria-busy={rows.isPlaceholderData}>
          <ResultsGrid set={data} firstRow={(page - 1) * PAGE_ROWS + 1} sorting={{ sort, onSort: (column) => show({ sort: nextSort(sort, column) }) }} />
          {data.rows.length === 0 && (
            <p className="px-3.5 py-4 text-md text-muted">
              {filters.length > 0 ? 'No row matches the filters.' : page > 1 ? 'There are no rows this far.' : 'This table is empty.'}
            </p>
          )}
        </div>
      )}
      <div className="flex items-center gap-3 border-t border-border bg-topnav px-3.5 py-2 text-sm text-muted">
        <span className="tabular-nums" role="status">
          {data === undefined || rows.error ? '' : rowsLabel(page, data.rows.length)}
        </span>
        {!rows.error && notes.length > 0 && <span className="truncate text-faint">{notes.join(' ')}</span>}
        <div className="ml-auto flex shrink-0 items-center gap-2">
          <Button variant="ghost" size="sm" disabled={page <= 1} onClick={() => show({ page: page - 1 })}>
            <ChevronLeft className="size-3.5" aria-hidden="true" />
            Previous
          </Button>
          <span className="tabular-nums">Page {page.toLocaleString('en-US')}</span>
          <Button variant="ghost" size="sm" disabled={!data?.hasMore || rows.isPlaceholderData || rows.error !== null} onClick={() => show({ page: page + 1 })}>
            Next
            <ChevronRight className="size-3.5" aria-hidden="true" />
          </Button>
        </div>
      </div>
    </section>
  );
}
