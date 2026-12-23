import type { SqlError, SqlRunResult } from '@basalt/shared';
import { LoaderCircle, Lock } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import { durationLabel, errorText, resultMeta, runNote, statementLabel } from '../../lib/sql-text';
import { cx } from '../ui/cx';
import { ResultsGrid } from './ResultsGrid';

/** What a tab's results area shows. Kept in memory only: results never go into the browser's storage. */
export type TabRun =
  | { kind: 'running'; runId: string | null; startedAt: number; label: string }
  /** `sent` is the text that ran, `firstLine` the editor line it starts on, `base` its offset in the editor. */
  | { kind: 'result'; result: SqlRunResult; sent: string; base: number; firstLine: number; readOnly: boolean }
  | { kind: 'plan'; plan: string[] }
  | { kind: 'plan-error'; error: SqlError; sent: string; firstLine: number }
  /** The request itself was refused or failed; nothing ran. */
  | { kind: 'refused'; message: string };

export type ResultsView = 'results' | 'history';

interface ResultsPanelProps {
  run: TabRun | undefined;
  readOnly: boolean;
  timeoutSeconds: number;
  view: ResultsView;
  onView(view: ResultsView): void;
  history: ReactNode;
  /** Copy and Export, on the right of the header. */
  actions?: ReactNode;
}

function ErrorBox({ title, lines, note }: { title: string; lines: string[]; note: string | null }) {
  return (
    <div role="alert" className="mx-3.5 my-3 flex flex-col gap-1.5 rounded-[9px] border border-danger-soft/25 bg-danger/10 px-[13px] py-[11px] text-md">
      <span className="font-[650] break-words whitespace-pre-wrap text-danger-soft">{title}</span>
      {lines.map((l) => (
        <span key={l} className="break-words whitespace-pre-wrap text-text">
          {l}
        </span>
      ))}
      {note !== null && <span className="text-muted">{note}</span>}
    </div>
  );
}

/** "0:04", counting while the query runs. */
function Elapsed({ since }: { since: number }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, []);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  return <>{`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`}</>;
}

function clock(seconds: number): string {
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

function ResultBody({ run }: { run: Extract<TabRun, { kind: 'result' }> }) {
  const { result, sent, firstLine, readOnly } = run;
  const note = runNote(result, readOnly);
  const err = result.error ? errorText(result.error, sent, firstLine) : null;
  return (
    <>
      {err && <ErrorBox {...err} note={note} />}
      {!err && note !== null && <p className="px-3.5 pt-3 text-md text-warn">{note}</p>}
      {result.notices.length > 0 && (
        <ul aria-label="Notices" className="flex flex-col gap-1 px-3.5 py-2.5 font-mono text-xs text-muted">
          {result.notices.map((n, i) => (
            <li key={i}>{n}</li>
          ))}
        </ul>
      )}
      {result.rows && <ResultsGrid set={result.rows} />}
      {!err && !result.rows && <p className="px-3.5 py-3 text-md text-muted">This query returned no rows to show.</p>}
    </>
  );
}

const VIEWS: ReadonlyArray<{ value: ResultsView; label: string }> = [
  { value: 'results', label: 'Results' },
  { value: 'history', label: 'History' },
];

/** Under the editor: the active tab's last run, or the project's history (mockup 05 §1–§3). */
export function ResultsPanel({ run, readOnly, timeoutSeconds, view, onView, history, actions }: ResultsPanelProps) {
  const result = run?.kind === 'result' ? run.result : null;
  const cut = result?.rows?.cellsCut === true;
  return (
    <section aria-label="Results" className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1.5 border-b border-border px-3.5 py-[9px]">
        <div role="tablist" aria-label="Results or history" className="inline-flex gap-0.5">
          {VIEWS.map((v) => (
            <button
              key={v.value}
              type="button"
              role="tab"
              aria-selected={view === v.value}
              onClick={() => onView(v.value)}
              className={cx(
                'cursor-pointer rounded-[6px] px-2.5 py-1 text-md font-[550] focus-visible:outline-2 focus-visible:outline-accent',
                view === v.value ? 'bg-track text-strong' : 'text-muted hover:text-text',
              )}
            >
              {v.label}
            </button>
          ))}
        </div>
        {view === 'results' && result && (
          <>
            <span role="status" className="flex items-center gap-1.5 text-sm text-muted">
              <span aria-hidden="true" className={cx('size-2 rounded-full', result.status === 'ok' ? 'bg-accent' : result.status === 'error' ? 'bg-danger' : 'bg-warn')} />
              {resultMeta(result)}
            </span>
            {result.statementCount > 1 && (
              <ul aria-label="Statements" className="flex flex-wrap gap-1.5">
                {result.statements.map((s) => (
                  <li key={s.index} title={durationLabel(s.durationMs)} className="rounded-[6px] border border-border px-[7px] py-0.5 font-mono text-2xs text-muted">
                    {statementLabel(run?.kind === 'result' ? run.sent : '', s)}
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
        <span className="flex-1" />
        {view === 'results' && actions}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {view === 'history' ? (
          history
        ) : (
          <>
            {readOnly && (
              <p className="sticky left-0 flex items-center gap-2 border-b border-border bg-warn/10 px-3.5 py-2 text-sm text-warn">
                <Lock className="size-[13px]" aria-hidden="true" />
                This tab can't change data.
              </p>
            )}
            {cut && <p className="sticky left-0 px-3.5 pt-2 text-xs text-muted">Long values are cut at 10,000 characters.</p>}
            {run === undefined && <p className="px-3.5 py-3 text-md text-muted">Run a query to see its rows here.</p>}
            {run?.kind === 'running' && (
              <div role="status" className="flex items-center gap-2 px-3.5 py-3 text-md text-muted">
                <LoaderCircle className="size-3.5 animate-spin text-accent" aria-hidden="true" />
                <span>
                  {run.label} <Elapsed since={run.startedAt} />
                </span>
                <span className="ml-auto text-xs text-faint">stops at {clock(timeoutSeconds)}</span>
              </div>
            )}
            {run?.kind === 'refused' && <ErrorBox title={run.message} lines={[]} note={null} />}
            {run?.kind === 'plan-error' && <ErrorBox {...errorText(run.error, run.sent, run.firstLine)} note={null} />}
            {run?.kind === 'plan' && (
              <pre aria-label="Query plan" className="min-w-max bg-code px-4 py-3 font-mono text-sm leading-[1.6] text-code-text">
                {run.plan.join('\n')}
              </pre>
            )}
            {run?.kind === 'result' && <ResultBody run={run} />}
          </>
        )}
      </div>
    </section>
  );
}
