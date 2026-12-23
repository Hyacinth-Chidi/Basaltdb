import type { SqlSchema, SqlSchemaTable } from '@basalt/shared';
import { ChevronDown, ChevronRight, CornerDownLeft, Eye, RefreshCw, Search, Table2, type LucideIcon } from 'lucide-react';
import { useMemo, useState, type ReactNode } from 'react';
import { compactCount, sqlName, tableLabel } from '../../lib/sql-text';
import { cx } from '../ui/cx';

const KIND: Record<SqlSchemaTable['kind'], { icon: LucideIcon; label: string }> = {
  table: { icon: Table2, label: 'Table' },
  partitioned: { icon: Table2, label: 'Partitioned table' },
  view: { icon: Eye, label: 'View' },
  materialized: { icon: Eye, label: 'Materialized view' },
  foreign: { icon: Table2, label: 'Foreign table' },
};

interface SchemaPanelProps {
  schema: SqlSchema | undefined;
  /** Why the tables couldn't be read, in place of the list. */
  error: string | null;
  refreshing: boolean;
  onRefresh(): void;
  onInsert(text: string): void;
  /** The saved queries, under the tables. */
  children?: ReactNode;
}

export function PanelHeading({ children, count, action }: { children: ReactNode; count: string | null; action?: ReactNode }) {
  return (
    <div className="flex items-center justify-between px-1.5 pt-2 pb-1 text-[10.5px] tracking-[0.06em] text-faint uppercase">
      <h2 className="font-normal">{children}</h2>
      <span className="flex items-center gap-1.5">
        {action}
        {count !== null && <span>{count}</span>}
      </span>
    </div>
  );
}

function TableRow({ table, onInsert }: { table: SqlSchemaTable; onInsert(text: string): void }) {
  const [open, setOpen] = useState(false);
  const label = tableLabel(table);
  const Chevron = open ? ChevronDown : ChevronRight;
  const Kind = KIND[table.kind];
  return (
    <li>
      <div className={cx('group flex items-center rounded-[6px] font-mono text-sm', open ? 'bg-[#14171d]' : 'hover:bg-white/[0.03]')}>
        <button
          type="button"
          aria-expanded={open}
          title={`${Kind.label} ${label}`}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 rounded-[6px] px-1.5 py-[5px] text-left text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
        >
          <Chevron className="size-[13px] shrink-0 text-faint" aria-hidden="true" />
          <Kind.icon className="size-[13px] shrink-0 text-faint" aria-hidden="true" />
          <span className="truncate">{label}</span>
          {table.rowEstimate !== null && (
            <span className="ml-auto pl-1.5 font-sans text-2xs text-faint" title="Rows (estimate)">
              {compactCount(table.rowEstimate)}
            </span>
          )}
        </button>
        <button
          type="button"
          aria-label={`Insert ${label} into the query`}
          title="Insert into the query"
          onClick={() => onInsert(sqlName(table))}
          className="hidden size-6 shrink-0 cursor-pointer place-items-center text-faint group-focus-within:grid group-hover:grid hover:text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
        >
          <CornerDownLeft className="size-3" aria-hidden="true" />
        </button>
      </div>
      {open && (
        <ul className="pb-1">
          {table.columns.map((c) => (
            <li key={c.name} className="flex justify-between gap-2 py-[3px] pr-1.5 pl-[26px] font-mono text-xs text-muted">
              <span className={cx('truncate', c.primaryKey && 'text-warn')} title={c.primaryKey ? `${c.name} (primary key)` : c.name}>
                {c.name}
              </span>
              <span className="shrink-0 text-faint" title={c.nullable ? 'Can be NULL' : 'NOT NULL'}>
                {c.type}
              </span>
            </li>
          ))}
        </ul>
      )}
    </li>
  );
}

/** The project's tables, with their columns a click away (mockup 05 §1). */
export function SchemaPanel({ schema, error, refreshing, onRefresh, onInsert, children }: SchemaPanelProps) {
  const [filter, setFilter] = useState('');
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return (schema?.tables ?? []).filter((t) => q === '' || `${t.schema}.${t.name}`.toLowerCase().includes(q));
  }, [schema, filter]);

  return (
    <aside aria-label="Tables and saved queries" className="flex min-h-0 flex-col gap-1 overflow-y-auto border-r border-border bg-topnav px-2.5 py-3">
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
            {shown.map((t) => (
              <TableRow key={`${t.schema}.${t.name}`} table={t} onInsert={onInsert} />
            ))}
          </ul>
          {schema.truncated && <p className="px-1.5 py-1 text-xs text-faint">Showing {schema.tables.length.toLocaleString('en-US')} tables</p>}
        </>
      )}
      {children}
    </aside>
  );
}
