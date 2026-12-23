import type { SqlRowSet } from '@basalt/shared';
import { isNumericType } from '../../lib/sql-text';
import { cx } from '../ui/cx';

/** One row set as text (mockup 05 §1): sticky header with each column's type, numbers on the right, NULL in italics. */
export function ResultsGrid({ set }: { set: SqlRowSet }) {
  const right = set.columns.map((c) => isNumericType(c.type));
  return (
    <table className="min-w-full border-separate border-spacing-0 font-mono text-sm">
      <thead>
        <tr>
          <th scope="col" className="sticky top-0 z-10 w-9 border-r border-b border-border bg-topnav px-3.5 py-[7px] text-right font-sans text-xs font-semibold text-faint">
            #
          </th>
          {set.columns.map((c, i) => (
            <th
              key={i}
              scope="col"
              className="sticky top-0 z-10 border-r border-b border-border bg-topnav px-3.5 py-[7px] text-left font-sans text-xs font-semibold whitespace-nowrap text-muted"
            >
              {/* The space is for screen readers, which would run the name and type together. */}
              {c.name}{' '}
              <small className="ml-1.5 font-mono text-2xs font-medium text-faint">{c.type}</small>
            </th>
          ))}
        </tr>
      </thead>
      <tbody>
        {set.rows.map((row, r) => (
          <tr key={r} className="hover:bg-white/[0.02]">
            <td className="border-r border-b border-border-soft px-3.5 py-1.5 text-right text-faint tabular-nums">{r + 1}</td>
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
