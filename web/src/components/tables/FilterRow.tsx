import type { SqlSchemaColumn, TableFilter, TableFilterOp } from '@basalt/shared';
import { Plus, X } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { FILTER_OPS, filterLabel, needsValue } from '../../lib/browse';
import { Button, Input, Select } from '../ui';

/** As the server allows. */
const MAX_FILTERS = 10;

interface FilterRowProps {
  columns: SqlSchemaColumn[];
  filters: TableFilter[];
  onChange(filters: TableFilter[]): void;
}

/** The filters in use, each with its own ✕, and one line to add another. Every filter must match. */
export function FilterRow({ columns, filters, onChange }: FilterRowProps) {
  const [column, setColumn] = useState(columns[0]?.name ?? '');
  const [op, setOp] = useState<TableFilterOp>('eq');
  const [value, setValue] = useState('');
  // A column dropped meanwhile isn't in the list any more.
  const chosen = columns.some((c) => c.name === column) ? column : (columns[0]?.name ?? '');

  function add(e: FormEvent): void {
    e.preventDefault();
    if (chosen === '' || filters.length >= MAX_FILTERS) return;
    onChange([...filters, { column: chosen, op, value: needsValue(op) ? value : '' }]);
    setValue('');
  }

  return (
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-3.5 py-2">
      {filters.map((f, i) => (
        <span key={`${i}-${filterLabel(f)}`} className="inline-flex max-w-[320px] items-center gap-1 rounded-control border border-accent/30 bg-accent/10 py-[3px] pr-1 pl-2.5 font-mono text-sm text-strong">
          <span className="truncate" title={filterLabel(f)}>
            {filterLabel(f)}
          </span>
          <button
            type="button"
            aria-label={`Remove filter: ${filterLabel(f)}`}
            onClick={() => onChange(filters.filter((_, at) => at !== i))}
            className="grid size-5 shrink-0 cursor-pointer place-items-center rounded-[5px] text-muted hover:text-strong focus-visible:outline-2 focus-visible:outline-accent"
          >
            <X className="size-3" aria-hidden="true" />
          </button>
        </span>
      ))}
      <form onSubmit={add} className="flex items-center gap-1.5">
        <Select aria-label="Filter column" value={chosen} onChange={(e) => setColumn(e.target.value)} className="h-[30px]! w-auto! max-w-[180px] px-2! font-mono text-sm!">
          {columns.map((c) => (
            <option key={c.name} value={c.name}>
              {c.name}
            </option>
          ))}
        </Select>
        <Select aria-label="Filter operator" value={op} onChange={(e) => setOp(e.target.value as TableFilterOp)} className="h-[30px]! w-auto! px-2! text-sm!">
          {FILTER_OPS.map((o) => (
            <option key={o.op} value={o.op}>
              {o.label}
            </option>
          ))}
        </Select>
        {needsValue(op) && (
          <Input aria-label="Filter value" placeholder="Value" mono maxLength={1000} value={value} onChange={(e) => setValue(e.target.value)} className="h-[30px]! w-[180px]! px-2!" />
        )}
        <Button variant="ghost" size="sm" type="submit" disabled={chosen === '' || filters.length >= MAX_FILTERS}>
          <Plus className="size-3.5" aria-hidden="true" />
          Add filter
        </Button>
      </form>
      {filters.length > 1 && (
        <Button variant="ghost" size="sm" onClick={() => onChange([])}>
          Clear all
        </Button>
      )}
    </div>
  );
}
