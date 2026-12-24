import type { SqlSchema, SqlSchemaTable } from '@basalt/shared';
import { Eye, RefreshCw, Search, Table2 } from 'lucide-react';
import { useMemo, useState } from 'react';
import { compactCount, tableLabel } from '../../lib/sql-text';
import { PanelHeading } from '../sql/SchemaPanel';
import { cx } from '../ui/cx';

interface TableListProps {
  schema: SqlSchema | undefined;
  /** Why the tables couldn't be read, in place of the list. */
  error: string | null;
  refreshing: boolean;
  onRefresh(): void;
  selected: Pick<SqlSchemaTable, 'schema' | 'name'> | null;
  onSelect(table: SqlSchemaTable): void;
}

/** The project's tables and views, one of them open. */
export function TableList({ schema, error, refreshing, onRefresh, selected, onSelect }: TableListProps) {
  const [filter, setFilter] = useState('');
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (schema?.tables ?? []).filter((t) => q === '' || `${t.schema}.${t.name}`.toLowerCase().includes(q));
  }, [schema, filter]);

  return (
    <aside aria-label="Tables" className="flex min-h-0 flex-col gap-1 overflow-y-auto border-r border-border bg-topnav px-2.5 py-3">
      <label className="mb-1 flex items-center gap-2 rounded-control border border-input-border bg-input px-[9px] py-[5px] text-sm focus-within:border-accent">
        <Search className="size-3.5 shrink-0 text-faint" aria-hidden="true" />
        <input
          type="search"
          aria-label="Filter tables"
          placeholder="Filter tables…"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="w-full min-w-0 bg-transparent text-text outline-none placeholder:text-faint"
        />
      </label>
      <PanelHeading
        count={schema ? String(shown.length) : null}
        action={
          <button
            type="button"
            aria-label="Refresh tables"
            title="Refresh"
            onClick={onRefresh}
            className="cursor-pointer rounded-[4px] p-0.5 hover:text-text focus-visible:outline-2 focus-visible:outline-accent"
          >
            <RefreshCw className={cx('size-3', refreshing && 'animate-spin')} aria-hidden="true" />
          </button>
        }
      >
        Tables
      </PanelHeading>
      {error !== null ? (
        <p role="alert" className="px-1.5 py-1 text-sm text-danger-soft">
          {error}
        </p>
      ) : schema === undefined ? (
        <div role="status" aria-label="Loading tables" className="flex flex-col gap-2 px-1.5 py-1">
          {[70, 50, 85, 60].map((w) => (
            <span key={w} className="h-3 animate-pulse rounded bg-track" style={{ width: `${w}%` }} />
          ))}
        </div>
      ) : (
        <>
          {shown.length === 0 && (
            <p className="px-1.5 py-1 text-sm text-muted">{schema.tables.length === 0 ? 'No tables yet.' : 'No table matches.'}</p>
          )}
          <ul className="flex flex-col gap-px">
            {shown.map((t) => {
              const label = tableLabel(t);
              const open = selected?.schema === t.schema && selected.name === t.name;
              const view = t.kind === 'view' || t.kind === 'materialized';
              const Icon = view ? Eye : Table2;
              return (
                <li key={`${t.schema}.${t.name}`}>
                  <button
                    type="button"
                    aria-current={open ? 'true' : undefined}
                    title={view ? `View ${label}` : label}
                    onClick={() => onSelect(t)}
                    className={cx(
                      'flex w-full min-w-0 cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-[5px] text-left font-mono text-sm',
                      'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent',
                      open ? 'bg-accent/12 text-ok' : 'text-text hover:bg-white/[0.03]',
                    )}
                  >
                    <Icon className={cx('size-[13px] shrink-0', !open && 'text-faint')} aria-hidden="true" />
                    <span className="truncate">{label}</span>
                    {t.rowEstimate !== null && (
                      <span className="ml-auto pl-1.5 font-sans text-2xs text-faint" title="Rows (estimate)">
                        {compactCount(t.rowEstimate)}
                      </span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
          {schema.truncated && <p className="px-1.5 py-1 text-xs text-faint">Showing {schema.tables.length.toLocaleString('en-US')} tables</p>}
        </>
      )}
    </aside>
  );
}
