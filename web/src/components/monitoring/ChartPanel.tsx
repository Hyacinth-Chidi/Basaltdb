import { useState, type ReactNode } from 'react';
import { Panel, Segmented } from '../ui';

interface ChartPanelProps {
  title: string;
  note: ReactNode;
  chart: ReactNode;
  /** The same numbers as rows, newest first. */
  table: { columns: string[]; rows: string[][] };
}

/** A chart with its name, and the same numbers as a table one click away. */
export function ChartPanel({ title, note, chart, table }: ChartPanelProps) {
  const [view, setView] = useState<'chart' | 'table'>('chart');
  return (
    <Panel className="min-w-0">
      <div className="flex items-center justify-between gap-3 px-3.5 pt-2.5 pb-1.5">
        <div className="min-w-0">
          <h2 className="font-semibold text-strong">{title}</h2>
          <p className="text-sm text-muted">{note}</p>
        </div>
        <Segmented aria-label={`${title}: show as`} value={view} onChange={setView} options={[{ value: 'chart', label: 'Chart' }, { value: 'table', label: 'Table' }]} />
      </div>
      {view === 'chart' ? (
        <div className="px-2 pb-2">{chart}</div>
      ) : (
        <div className="mb-2 h-[190px] overflow-y-auto" tabIndex={0} role="region" aria-label={`${title}, as a table`}>
          <table className="w-full border-collapse text-md">
            <thead>
              <tr>
                {table.columns.map((c, i) => (
                  <th key={c} scope="col" className={`sticky top-0 bg-panel px-3.5 py-1.5 text-xs font-semibold text-muted ${i === 0 ? 'text-left' : 'text-right'}`}>
                    {c}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {table.rows.map((row) => (
                <tr key={row[0]} className="border-t border-border-soft">
                  {row.map((v, i) => (
                    <td key={i} className={`px-3.5 py-1.5 tabular-nums ${i === 0 ? 'text-left text-text' : 'text-right text-strong'}`}>
                      {v}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {table.rows.length === 0 && <p className="px-3.5 py-3 text-md text-muted">No samples yet.</p>}
        </div>
      )}
    </Panel>
  );
}
