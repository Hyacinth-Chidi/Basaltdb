import type { SlowQuery } from '@basalt/shared';
import { durationLabel, firstLine } from '../../lib/sql-text';
import { CopyButton, Panel } from '../ui';

const COLUMNS = ['Average', 'Slowest', 'Runs', 'Rows'];

/** The ten queries with the highest average time. `queries` is null when the server doesn't keep them. */
export function SlowQueries({ queries, reachable }: { queries: SlowQuery[] | null; reachable: boolean }) {
  return (
    <Panel className="min-w-0">
      <div className="border-b border-border px-3.5 py-2.5">
        <h2 className="font-semibold text-strong">Slowest queries</h2>
        <p className="text-sm text-muted">By average time, since the server last cleared its figures. Values are left out.</p>
      </div>
      {queries === null ? (
        <p className="px-3.5 py-4 text-md text-muted">
          {reachable ? (
            <>
              This server doesn’t keep query times. It needs the <span className="font-mono text-code-text">pg_stat_statements</span> extension.
            </>
          ) : (
            'Not known while the server can’t be reached.'
          )}
        </p>
      ) : queries.length === 0 ? (
        <p className="px-3.5 py-4 text-md text-muted">No queries yet.</p>
      ) : (
        <table className="w-full table-fixed border-collapse text-md">
          <thead>
            <tr className="text-xs text-muted">
              <th scope="col" className="px-3.5 py-2 text-left font-semibold">
                Query
              </th>
              {COLUMNS.map((c) => (
                <th key={c} scope="col" className="w-[92px] px-3.5 py-2 text-right font-semibold">
                  {c}
                </th>
              ))}
              <th scope="col" className="w-[92px]">
                <span className="sr-only">Copy</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {queries.map((q, i) => (
              <tr key={i} className="border-t border-border-soft">
                <td className="truncate px-3.5 py-2 font-mono text-sm text-text" title={q.query}>
                  {firstLine(q.query, 300)}
                </td>
                <td className="px-3.5 py-2 text-right text-strong tabular-nums">{durationLabel(q.meanMs)}</td>
                <td className="px-3.5 py-2 text-right text-muted tabular-nums">{durationLabel(q.maxMs)}</td>
                <td className="px-3.5 py-2 text-right text-muted tabular-nums">{q.calls.toLocaleString('en-US')}</td>
                <td className="px-3.5 py-2 text-right text-muted tabular-nums">{q.rows.toLocaleString('en-US')}</td>
                <td className="pr-2 text-right">
                  <CopyButton text={q.query} label="Copy" />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}
