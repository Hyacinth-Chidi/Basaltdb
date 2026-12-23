import { useQueryClient } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { formatDialect, postgresql } from 'sql-formatter';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { cancelSql, explainSql, refreshAfterSqlRun, runSql, useProject, useSqlSchema } from '../../api/queries';
import { CodeEditor, type CodeEditorHandle } from '../../components/sql/CodeEditor';
import { EditorTabs } from '../../components/sql/EditorTabs';
import { EditorToolbar } from '../../components/sql/EditorToolbar';
import { ResultsPanel, type ResultsView, type TabRun } from '../../components/sql/ResultsPanel';
import { SchemaPanel } from '../../components/sql/SchemaPanel';
import { toast } from '../../components/ui';
import { closeTab, loadTabs, makeId, newTab, saveTabs, updateTab } from '../../lib/sql-tabs';
import { lineCol, runText } from '../../lib/sql-text';

const DEFAULT_TIMEOUT_SECONDS = 60;
const CANCEL_RETRY_MS = 250;

/** A run as it was asked for: which tab, which text, and where in the editor that text sits. */
interface Job { tabId: string; runId: string; sql: string; base: number; firstLine: number; readOnly: boolean }

const messageOf = (e: unknown) => (e instanceof ApiError ? e.message : 'Couldn’t reach Basalt. Check your connection, then try again.');
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Its own editor per project: switching projects must never carry one project's tabs, or a running query, into another. */
export function SqlEditorPage() {
  const { name } = useParams({ strict: false }) as { name: string };
  return <SqlEditor key={name} name={name} />;
}

/** The SQL Editor (mockup 05): tables on the left, the open queries, and the active one's results under it. */
function SqlEditor({ name }: { name: string }) {
  const qc = useQueryClient();
  const project = useProject(name).data;
  const timeoutSeconds = project?.editorTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const schema = useSqlSchema(name);

  const [tabs, setTabs] = useState(() => loadTabs(name, localStorage));
  const [runs, setRuns] = useState<Readonly<Record<string, TabRun>>>({});
  const [view, setView] = useState<ResultsView>('results');
  const editor = useRef<CodeEditorHandle>(null);
  /** Requests still open, by tab. Closing the request is what stops a query nobody is waiting for. */
  const pending = useRef(new Map<string, { runId: string; abort: AbortController }>());
  const activeId = useRef(tabs.activeId);
  activeId.current = tabs.activeId;

  const active = tabs.tabs.find((t) => t.id === tabs.activeId)!;
  const activeRun = runs[active.id];
  const running = new Set(Object.entries(runs).filter(([, r]) => r.kind === 'running').map(([id]) => id));

  useEffect(() => saveTabs(name, tabs, localStorage), [name, tabs]);

  // Leaving the editor ends its queries: their results have nowhere to go, and no page left could cancel them.
  useEffect(() => {
    const open = pending.current;
    return () => {
      for (const { abort } of open.values()) abort.abort();
      open.clear();
    };
  }, []);

  const setRun = useCallback((tabId: string, run: TabRun) => setRuns((all) => ({ ...all, [tabId]: run })), []);

  /** Underlines an error, unless the text has changed (or another tab is showing) since it was sent. */
  function mark(job: Pick<Job, 'tabId' | 'sql' | 'base'>, position: number | null): void {
    const ed = editor.current;
    if (position === null || !ed || activeId.current !== job.tabId) return;
    if (ed.doc().slice(job.base, job.base + job.sql.length) === job.sql) ed.markError(job.base + position);
  }

  /** What Run and Explain send: the selection, else everything. */
  function takeText(): Pick<Job, 'tabId' | 'sql' | 'base' | 'firstLine' | 'readOnly'> | null {
    const ed = editor.current;
    if (!ed || pending.current.has(active.id)) return null;
    ed.markError(null);
    const { text, base } = runText(ed.doc(), ed.selection());
    setView('results');
    return { tabId: active.id, sql: text, base, firstLine: lineCol(ed.doc(), base).line, readOnly: active.readOnly };
  }

  async function send(job: Job): Promise<void> {
    const abort = new AbortController();
    pending.current.set(job.tabId, { runId: job.runId, abort });
    setRun(job.tabId, { kind: 'running', runId: job.runId, startedAt: Date.now(), label: 'Running…' });
    try {
      const result = await runSql(name, { runId: job.runId, sql: job.sql, readOnly: job.readOnly }, abort.signal);
      setRun(job.tabId, { kind: 'result', result, sent: job.sql, base: job.base, firstLine: job.firstLine, readOnly: job.readOnly });
      mark(job, result.error?.position ?? null);
      refreshAfterSqlRun(qc, name, !job.readOnly);
    } catch (e) {
      if (abort.signal.aborted) return;
      setRun(job.tabId, { kind: 'refused', message: messageOf(e) });
    } finally {
      if (pending.current.get(job.tabId)?.runId === job.runId) pending.current.delete(job.tabId);
    }
  }

  function run(): void {
    const taken = takeText();
    if (taken) void send({ ...taken, runId: makeId() });
  }

  /** Asks until the run is found: right after Run it may not have reached Postgres yet. The run's own answer ends it. */
  async function cancel(): Promise<void> {
    const job = pending.current.get(active.id);
    if (!job) return;
    while (pending.current.get(active.id)?.runId === job.runId && !job.abort.signal.aborted) {
      try {
        await cancelSql(name, job.runId);
        return;
      } catch (e) {
        if (!(e instanceof ApiError && e.code === 'not_running')) {
          toast(messageOf(e));
          return;
        }
        await wait(CANCEL_RETRY_MS);
      }
    }
  }

  async function explain(): Promise<void> {
    const taken = takeText();
    if (!taken) return;
    const runId = makeId();
    const abort = new AbortController();
    pending.current.set(taken.tabId, { runId, abort });
    setRun(taken.tabId, { kind: 'running', runId: null, startedAt: Date.now(), label: 'Planning…' });
    try {
      const { plan, error } = await explainSql(name, taken.sql);
      if (abort.signal.aborted) return;
      if (error) {
        setRun(taken.tabId, { kind: 'plan-error', error, sent: taken.sql, firstLine: taken.firstLine });
        mark(taken, error.position);
      } else setRun(taken.tabId, { kind: 'plan', plan: plan ?? [] });
    } catch (e) {
      if (!abort.signal.aborted) setRun(taken.tabId, { kind: 'refused', message: messageOf(e) });
    } finally {
      if (pending.current.get(taken.tabId)?.runId === runId) pending.current.delete(taken.tabId);
    }
  }

  function format(): void {
    const ed = editor.current;
    if (!ed) return;
    try {
      ed.replaceAll(formatDialect(ed.doc(), { dialect: postgresql, keywordCase: 'preserve' }));
    } catch {
      toast('Couldn’t format this query. Check its syntax first.');
    }
  }

  function close(id: string): void {
    pending.current.get(id)?.abort.abort();
    pending.current.delete(id);
    setRuns(({ [id]: _closed, ...rest }) => rest);
    setTabs((s) => closeTab(s, id));
  }

  return (
    <div className="grid min-h-0 flex-1 grid-cols-[228px_minmax(0,1fr)]">
      <h1 className="sr-only">SQL Editor</h1>
      <SchemaPanel
        schema={schema.data}
        error={schema.data === undefined && schema.error ? messageOf(schema.error) : null}
        refreshing={schema.isFetching}
        onRefresh={() => void schema.refetch()}
        onInsert={(text) => editor.current?.insert(text)}
      />
      <div className="flex min-h-0 min-w-0 flex-col">
        <EditorTabs
          state={tabs}
          running={running}
          onActivate={(id) => setTabs((s) => ({ ...s, activeId: id }))}
          onClose={close}
          onNew={() => setTabs((s) => newTab(s))}
          onRename={(id, title) => setTabs((s) => updateTab(s, id, { title }))}
        />
        <EditorToolbar
          readOnly={active.readOnly}
          onReadOnly={(readOnly) => setTabs((s) => updateTab(s, active.id, { readOnly }))}
          timeoutSeconds={timeoutSeconds}
          running={activeRun?.kind === 'running'}
          cancellable={activeRun?.kind === 'running' && activeRun.runId !== null}
          onRun={run}
          onCancel={() => void cancel()}
          onFormat={format}
          onExplain={() => void explain()}
        />
        <div className="flex h-[45%] shrink-0 flex-col border-b border-border">
          <CodeEditor
            ref={editor}
            docId={active.id}
            value={active.sql}
            onChange={(sql) => setTabs((s) => updateTab(s, activeId.current, { sql }))}
            onRun={run}
            schema={schema.data}
          />
        </div>
        <ResultsPanel run={activeRun} readOnly={active.readOnly} timeoutSeconds={timeoutSeconds} view={view} onView={setView} history={null} />
      </div>
    </div>
  );
}
