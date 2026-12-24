import type { SqlColumn, TableSort } from '@basalt/shared';
import { ArrowDown, ArrowUp, KeyRound } from 'lucide-react';
import { isNumericType } from '../../lib/sql-text';
import { cx } from '../ui/cx';

interface ResultsGridProps {
  set: { columns: ReadonlyArray<SqlColumn & { primaryKey?: boolean }>; rows: Array<Array<string | null>> };
  /** The first row's number. */
  firstRow?: number;
  /** Makes the headers buttons that ask for another order (the Tables page). */
  sorting?: { sort: TableSort | null; onSort(column: string): void };
}

/** One row set as text (mockup 05 §1): sticky header with each column's type, numbers on the right, NULL in italics. */
export function ResultsGrid({ set, firstRow = 1, sorting }: ResultsGridProps) {
  const right = set.columns.map((c) => isNumericType(c.type));
  return (
    <table className="min-w-full border-separate border-spacing-0 font-mono text-sm">
      <thead>
        <tr>
          <th scope="col" className="sticky top-0 z-10 w-9 border-r border-b border-border bg-topnav px-3.5 py-[7px] text-right font-sans text-xs font-semibold text-faint">
            #
          </th>
          {set.columns.map((c, i) => {
            const sorted = sorting?.sort?.column === c.name ? (sorting.sort.desc ? 'descending' : 'ascending') : undefined;
            const Arrow = sorted === 'descending' ? ArrowDown : ArrowUp;
            // The space is for screen readers, which would run the name and type together.
            const label = (
              <>
                {c.primaryKey && <KeyRound className="mr-1.5 inline size-3 text-warn" role="img" aria-label="Primary key" />}
                {c.name}{' '}
                <small className="ml-1.5 font-mono text-2xs font-medium text-faint">{c.type}</small>
              </>
            );
            return (
              <th
                key={i}
                scope="col"
                aria-sort={sorted}
                className={cx(
                  'sticky top-0 z-10 border-r border-b border-border bg-topnav text-left font-sans text-xs font-semibold whitespace-nowrap text-muted',
                  !sorting && 'px-3.5 py-[7px]',
                )}
              >
                {sorting ? (
                  <button
                    type="button"
                    title={`Sort by ${c.name}`}
                    onClick={() => sorting.onSort(c.name)}
                    className="flex w-full cursor-pointer items-center px-3.5 py-[7px] text-left font-semibold hover:text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
                  >
                    <span>{label}</span>
                    {sorted && <Arrow className="ml-1.5 size-3 shrink-0 text-ok" aria-hidden="true" />}
                  </button>
                ) : (
                  label
                )}
              </th>
            );
          })}
        </tr>
      </thead>
      <tbody>
        {set.rows.map((row, r) => (
          <tr key={r} className="hover:bg-white/[0.02]">
            <td className="border-r border-b border-border-soft px-3.5 py-1.5 text-right text-faint tabular-nums">{firstRow + r}</td>
            {row.map((v, i) => (
              <td
                key={i}
                title={v ?? undefined}
                className={cx(
                  'max-w-[420px] truncate border-r border-b border-border-soft px-3.5 py-1.5 whitespace-pre',
                  right[i] ? 'text-right tabular-nums' : 'text-left',
                  v === null ? 'text-faint italic' : 'text-text',
                )}
              >
                {v ?? 'NULL'}
              </td>
            ))}
          </tr>
        ))}
      </tbody>
    </table>
  );
}
