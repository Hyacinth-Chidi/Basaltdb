import type { SqlHistoryEntry } from '@basalt/shared';
import { useSqlHistory } from '../../api/queries';
import { formatWhen } from '../../lib/backups';
import { firstLine, historyCell } from '../../lib/sql-text';
import { Button } from '../ui';
import { cx } from '../ui/cx';
import { messageOf } from './message';

/** The project's past runs, newest first (mockup 05 §3). Clicking one opens its text in a new tab. */
export function HistoryList({ projectName, onOpen }: { projectName: string; onOpen(e: SqlHistoryEntry): void }) {
  const history = useSqlHistory(projectName);
  const now = new Date();
  const entries = history.data?.pages.flatMap((p) => p.entries);

  if (entries === undefined) {
    return history.error ? (
      <p role="alert" className="px-3.5 py-3 text-md text-danger-soft">
        {messageOf(history.error)}
      </p>
    ) : (
      <p role="status" className="px-3.5 py-3 text-md text-muted">
        Loading…
      </p>
    );
  }
  if (entries.length === 0) return <p className="px-3.5 py-3 text-md text-muted">Queries you run here are listed for you to reopen.</p>;

  return (
    <>
      <ul aria-label="Past runs">
        {entries.map((e) => {
          const cell = historyCell(e);
          return (
            <li key={e.id} className="border-b border-border-soft">
              <button
                type="button"
                title={e.error ?? 'Open in a new tab'}
                onClick={() => onOpen(e)}
                className="grid w-full cursor-pointer grid-cols-[120px_minmax(0,1fr)_auto_14px] items-center gap-3 px-3.5 py-2 text-left text-sm hover:bg-white/[0.02] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
              >
                <span className="whitespace-nowrap text-muted">{formatWhen(e.ranAt, now).replace(', ', ' ')}</span>
                <span className="flex min-w-0 items-center gap-1.5">
                  <span className="truncate font-mono text-xs text-code-text">{firstLine(e.sql)}</span>
                  {e.readOnly && <span className="shrink-0 rounded-[5px] border border-warn/30 px-1.5 py-px text-2xs text-warn">read-only</span>}
                </span>
                <span className="text-right whitespace-nowrap text-muted tabular-nums">{cell.text}</span>
                <span
                  role="img"
                  aria-label={cell.outcome}
                  className={cx('text-right', e.status === 'ok' ? 'text-muted' : e.status === 'error' ? 'text-danger-soft' : 'text-warn')}
                >
                  {cell.mark}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
      {history.hasNextPage && (
        <div className="px-3.5 py-3">
          <Button variant="ghost" size="sm" loading={history.isFetchingNextPage} onClick={() => void history.fetchNextPage()}>
            Load more
          </Button>
        </div>
      )}
    </>
  );
}
