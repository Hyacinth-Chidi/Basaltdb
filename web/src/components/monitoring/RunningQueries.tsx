import type { RunningQuery } from '@basalt/shared';
import { useCancelQuery, useRunningQueries } from '../../api/queries';
import { durationLabel, firstLine } from '../../lib/sql-text';
import { messageOf } from '../sql/message';
import { Badge, Button, Panel, toast } from '../ui';

const STATE: Record<RunningQuery['state'], { label: string; title: string; tone: 'ok' | 'warn' }> = {
  running: { label: 'Running', title: 'Postgres is working on it', tone: 'ok' },
  waiting: { label: 'Waiting', title: 'Waiting for a lock another session holds', tone: 'warn' },
  'open-transaction': { label: 'Open transaction', title: 'Nothing is running, but its transaction is still open and can hold locks', tone: 'warn' },
};

/** Who runs it: the user, and the program as it names itself. The dashboard's own sessions go by their page's name. */
function client(q: RunningQuery): string {
  const app = q.application.startsWith('basalt-sql') ? 'SQL Editor' : q.application === 'basalt-tables' ? 'Tables' : q.application;
  return app === '' ? q.role : `${q.role} · ${app}`;
}

/** What the database is doing now, longest first, each running query with its own Cancel. */
export function RunningQueries({ projectName }: { projectName: string }) {
  const queries = useRunningQueries(projectName);
  const cancel = useCancelQuery(projectName);

  async function stop(q: RunningQuery): Promise<void> {
    try {
      await cancel.mutateAsync(q);
      toast('Query cancelled');
    } catch (e) {
      toast(messageOf(e));
    }
  }

  return (
    <Panel className="min-w-0">
      <h2 className="border-b border-border px-3.5 py-2.5 font-semibold text-strong">Running now</h2>
      {queries.error ? (
        <p role="alert" className="px-3.5 py-4 text-md text-danger-soft">
          {messageOf(queries.error)}
        </p>
      ) : queries.data === undefined ? (
        <p className="px-3.5 py-4 text-md text-muted">Loading…</p>
      ) : queries.data.length === 0 ? (
        <p className="px-3.5 py-4 text-md text-muted">Nothing is running.</p>
      ) : (
        <ul>
          {queries.data.map((q) => (
            <li key={`${q.pid}-${q.startedAt}`} className="flex items-center gap-3 border-b border-border-soft px-3.5 py-2 text-md last:border-b-0">
              <span className="w-[62px] shrink-0 text-right text-strong tabular-nums">{durationLabel(q.durationMs)}</span>
              <span className="w-[116px] shrink-0" title={STATE[q.state].title}>
                <Badge tone={STATE[q.state].tone}>{STATE[q.state].label}</Badge>
              </span>
              <span className="min-w-0 flex-1 truncate font-mono text-sm text-text" title={q.query}>
                {firstLine(q.query, 300)}
              </span>
              <span className="max-w-[200px] shrink-0 truncate text-sm text-muted" title={client(q)}>
                {client(q)}
              </span>
              <span className="flex w-[72px] shrink-0 justify-end">
                {q.state !== 'open-transaction' && (
                  <Button
                    variant="danger-soft"
                    size="sm"
                    aria-label={`Cancel query: ${firstLine(q.query, 60)}`}
                    disabled={cancel.isPending}
                    onClick={() => void stop(q)}
                  >
                    Cancel
                  </Button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}
