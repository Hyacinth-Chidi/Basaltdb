import type { GuardReport, SqlHistoryEntry } from '@basalt/shared';
import { useQueryClient } from '@tanstack/react-query';
import { useParams } from '@tanstack/react-router';
import { KeyRound, Save } from 'lucide-react';
import { formatDialect, postgresql } from 'sql-formatter';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError } from '../../api/client';
import { cancelSql, explainSql, refreshAfterSqlRun, runSql, useProject, useSqlSchema, useUpdateSavedQuery } from '../../api/queries';
import { EnterPasswordDialog } from '../../components/projects/EnterPasswordDialog';
import { CodeEditor, type CodeEditorHandle } from '../../components/sql/CodeEditor';
import { EditorTabs } from '../../components/sql/EditorTabs';
import { EditorToolbar } from '../../components/sql/EditorToolbar';
import { GuardDialog } from '../../components/sql/GuardDialog';
import { HistoryList } from '../../components/sql/HistoryList';
import { messageOf, runFailure } from '../../components/sql/message';
import { ResultActions } from '../../components/sql/ResultActions';
import { ResultsPanel, type ResultsView, type TabRun } from '../../components/sql/ResultsPanel';
import { SavedQueries } from '../../components/sql/SavedQueries';
import { SaveQueryDialog } from '../../components/sql/SaveQueryDialog';
import { SchemaPanel } from '../../components/sql/SchemaPanel';
import { Button, Dialog, EmptyState, toast } from '../../components/ui';
import { limitedText } from '../../lib/adopted';
import {
  closeTab, forgetSaved, isTabsKey, loadTabs, makeId, MAX_TABS, newTab, openSaved, renameSaved, syncTabs, tabSaved, updateTab, type TabsState,
} from '../../lib/sql-tabs';
import { lineCol, runText, suggestedName } from '../../lib/sql-text';

const DEFAULT_TIMEOUT_SECONDS = 60;
const CANCEL_RETRY_MS = 250;

/** A run as it was asked for: which tab, which text, and where in the editor that text sits. */
interface Job { tabId: string; runId: string; sql: string; base: number; firstLine: number; readOnly: boolean }

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Its own editor per project: switching projects must never carry one project's tabs, or a running query, into another. */
export function SqlEditorPage() {
  const { name } = useParams({ strict: false }) as { name: string };
  const project = useProject(name).data;
  const [entering, setEntering] = useState(false);
  if (project && project.source === 'adopted' && !project.passwordKnown) {
    return (
      <div className="p-6">
        <h1 className="sr-only">SQL Editor</h1>
        <EmptyState
          icon={KeyRound}
          title="Basaltdb needs this database’s password"
          body={<>The editor logs in as <span className="font-mono">{project.roleName}</span>, the user your app connects as.</>}
          action={
            <Button variant="primary" onClick={() => setEntering(true)}>
              Enter password
            </Button>
          }
        />
        {entering && <EnterPasswordDialog project={project} onClose={() => setEntering(false)} />}
      </div>
    );
  }
  return <SqlEditor key={name} name={name} />;
}

/** The SQL Editor (mockup 05): tables on the left, the open queries, and the active one's results under it. */
function SqlEditor({ name }: { name: string }) {
  const qc = useQueryClient();
  const project = useProject(name).data;
  const timeoutSeconds = project?.editorTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const schema = useSqlSchema(name);

  /** A login that reaches further than this project: tabs start Read-only, and Read & write is asked about. */
  const limited = project?.limitedReason ?? null;
  const [tabs, setTabs] = useState(() => loadTabs(name, localStorage, limited !== null));
  /** The tab asking to become Read & write, in limited mode. */
  const [unlocking, setUnlocking] = useState<string | null>(null);
  const [runs, setRuns] = useState<Readonly<Record<string, TabRun>>>({});
  const [view, setView] = useState<ResultsView>('results');
  /** Runs the server wants confirmed first, oldest first. Nothing of them has run. */
  const [guarded, setGuarded] = useState<Array<{ job: Job; report: GuardReport }>>([]);
  /** The tab whose first save is being named. */
  const [naming, setNaming] = useState<string | null>(null);
  const updateSaved = useUpdateSavedQuery(name);
  const editor = useRef<CodeEditorHandle>(null);
  /** Requests still open, by tab. Closing the request is what stops a query nobody is waiting for. */
  const pending = useRef(new Map<string, { runId: string; abort: AbortController; cancelled: boolean }>());
  const activeId = useRef(tabs.activeId);
  activeId.current = tabs.activeId;

  const active = tabs.tabs.find((t) => t.id === tabs.activeId)!;
  const activeRun = runs[active.id];
  const namingTab = tabs.tabs.find((t) => t.id === naming);
  const running = new Set(Object.entries(runs).filter(([, r]) => r.kind === 'running').map(([id]) => id));

  // Keeps the tabs in the browser, and in step with another window open on this project.
  const latestTabs = useRef(tabs);
  latestTabs.current = tabs;
  const keptTabs = useRef(tabs);
  const sync = useCallback(() => {
    const mine = latestTabs.current;
    const { base, state } = syncTabs(name, keptTabs.current, mine, localStorage);
    keptTabs.current = base;
    if (state === mine) return;
    setTabs(state);
    // The editor takes a new text only with a new tab, so one changed elsewhere is put in (undo brings the old one back).
    const showing = state.tabs.find((t) => t.id === mine.activeId);
    if (showing && editor.current && showing.sql !== editor.current.doc()) editor.current.replaceAll(showing.sql, true);
  }, [name]);
  useEffect(sync, [sync, tabs]);
  useEffect(() => {
    const changed = (e: StorageEvent) => { if (isTabsKey(name, e.key)) sync(); };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [name, sync]);

  // A closed tab, here or in another window, takes its query and its question with it.
  useEffect(() => {
    const isOpen = (id: string) => tabs.tabs.some((t) => t.id === id);
    for (const [id, { abort }] of pending.current) {
      if (isOpen(id)) continue;
      abort.abort();
      pending.current.delete(id);
    }
    setGuarded((all) => (all.every((g) => isOpen(g.job.tabId)) ? all : all.filter((g) => isOpen(g.job.tabId))));
  }, [tabs]);

  // Leaving the editor ends its queries: their results have nowhere to go, and no page left could cancel them.
  useEffect(() => {
    const open = pending.current;
    return () => {
      for (const { abort } of open.values()) abort.abort();
      open.clear();
    };
  }, []);

  const setRun = useCallback((tabId: string, run: TabRun | undefined) => {
    setRuns(({ [tabId]: _before, ...rest }) => (run === undefined ? rest : { ...rest, [tabId]: run }));
  }, []);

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

  async function send(job: Job, confirmName?: string): Promise<void> {
    const abort = new AbortController();
    const mine = { runId: job.runId, abort, cancelled: false };
    const before = runs[job.tabId];
    pending.current.set(job.tabId, mine);
    setRun(job.tabId, { kind: 'running', runId: job.runId, startedAt: Date.now(), label: 'Running…' });
    try {
      const result = await runSql(name, { runId: job.runId, sql: job.sql, readOnly: job.readOnly, confirmName }, abort.signal);
      setRun(job.tabId, { kind: 'result', result, sent: job.sql, base: job.base, firstLine: job.firstLine, readOnly: job.readOnly });
      mark(job, result.error?.position ?? null);
      refreshAfterSqlRun(qc, name, !job.readOnly);
    } catch (e) {
      if (abort.signal.aborted) return;
      const report = e instanceof ApiError && e.code === 'needs_confirmation' ? (e.body as { guard?: GuardReport }).guard : undefined;
      if (report) {
        // Nothing ran, so the tab still shows its last result. Cancel pressed meanwhile already answered the question.
        setRun(job.tabId, before);
        if (!mine.cancelled) {
          setTabs((s) => (s.tabs.some((t) => t.id === job.tabId) ? { ...s, activeId: job.tabId } : s));
          setGuarded((all) => [...all, { job, report }]);
        }
        return;
      }
      setRun(job.tabId, { kind: 'refused', message: runFailure(e, job.readOnly) });
    } finally {
      if (pending.current.get(job.tabId)?.runId === job.runId) pending.current.delete(job.tabId);
    }
  }

  function run(): void {
    const taken = takeText();
    if (taken) void send({ ...taken, runId: makeId() });
  }

  /** The guard dialog's answer, for the run it is showing. */
  function answer(confirmed: boolean): void {
    const asked = guarded[0];
    setGuarded((all) => all.slice(1));
    if (confirmed && asked) void send(asked.job, name);
    // The dialog gives focus back to a button that may be gone by now.
    requestAnimationFrame(() => editor.current?.focus());
  }

  /** Asks until the run is found: right after Run it may not have reached Postgres yet. The run's own answer ends it. */
  async function cancel(): Promise<void> {
    const job = pending.current.get(active.id);
    if (!job) return;
    job.cancelled = true;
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
    pending.current.set(taken.tabId, { runId, abort, cancelled: false });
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

  /** Opens something in a tab, unless every tab is taken. */
  function open(next: (s: TabsState) => TabsState): void {
    const after = next(tabs);
    if (after === tabs) toast(`At most ${MAX_TABS} open queries. Close one first.`);
    else setTabs(after);
  }

  function reopen(e: SqlHistoryEntry): void {
    // A query cut short could still run and do something else than it did, so that one can't change data.
    open((s) => newTab(s, { sql: e.sql, readOnly: e.readOnly || e.sqlTruncated || limited !== null }));
    if (e.sqlTruncated) toast('History keeps the first 20,000 characters of a query. This tab is read-only.');
  }

  async function save(): Promise<void> {
    const { id, savedQueryId, sql } = active;
    if (savedQueryId === null) {
      setNaming(id);
      return;
    }
    try {
      const q = await updateSaved.mutateAsync({ id: savedQueryId, sql });
      setTabs((s) => tabSaved(s, id, q));
      toast('Saved');
    } catch (e) {
      if (e instanceof ApiError && e.status === 404) {
        // Deleted meanwhile, in another window: save it as a new one.
        setTabs((s) => forgetSaved(s, savedQueryId));
        setNaming(id);
      } else toast(messageOf(e));
    }
  }

  function close(id: string): void {
    setRuns(({ [id]: _closed, ...rest }) => rest);
    setTabs((s) => closeTab(s, id, limited !== null));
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
      >
        <SavedQueries
          projectName={name}
          activeId={active.savedQueryId}
          onOpen={(q) => open((s) => openSaved(s, q, limited !== null))}
          onRenamed={(q) => setTabs((s) => renameSaved(s, q))}
          onDeleted={(id) => setTabs((s) => forgetSaved(s, id))}
        />
      </SchemaPanel>
      <div className="flex min-h-0 min-w-0 flex-col">
        <EditorTabs
          state={tabs}
          running={running}
          onActivate={(id) => setTabs((s) => ({ ...s, activeId: id }))}
          onClose={close}
          onNew={() => setTabs((s) => newTab(s, { readOnly: limited !== null }))}
          onRename={(id, title) => setTabs((s) => updateTab(s, id, { title }))}
        />
        <EditorToolbar
          readOnly={active.readOnly}
          onReadOnly={(readOnly) => {
            if (!readOnly && active.readOnly && limited !== null) setUnlocking(active.id);
            else setTabs((s) => updateTab(s, active.id, { readOnly }));
          }}
          timeoutSeconds={timeoutSeconds}
          running={activeRun?.kind === 'running'}
          cancellable={activeRun?.kind === 'running' && activeRun.runId !== null}
          onRun={run}
          onCancel={() => void cancel()}
          onFormat={format}
          onExplain={() => void explain()}
        >
          <Button variant="ghost" size="sm" onClick={() => void save()} loading={updateSaved.isPending} disabled={active.sql.trim() === ''}>
            {!updateSaved.isPending && <Save className="size-3.5" aria-hidden="true" />}
            Save
          </Button>
        </EditorToolbar>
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
        <ResultsPanel
          run={activeRun}
          readOnly={active.readOnly}
          timeoutSeconds={timeoutSeconds}
          view={view}
          onView={setView}
          history={<HistoryList projectName={name} onOpen={reopen} />}
          actions={activeRun?.kind === 'result' && activeRun.result.rows ? <ResultActions projectName={name} result={activeRun.result} sent={activeRun.sent} /> : null}
        />
      </div>
      {guarded[0] && (
        <GuardDialog key={guarded[0].job.runId} projectName={name} report={guarded[0].report} onConfirm={() => answer(true)} onCancel={() => answer(false)} />
      )}
      {unlocking !== null && limited !== null && project && (
        <Dialog
          open
          onClose={() => setUnlocking(null)}
          title="This login can reach other databases"
          footer={
            <>
              <Button variant="ghost" onClick={() => setUnlocking(null)}>
                Stay read-only
              </Button>
              <Button
                variant="danger"
                onClick={() => {
                  setTabs((s) => updateTab(s, unlocking, { readOnly: false }));
                  setUnlocking(null);
                }}
              >
                Allow changes in this tab
              </Button>
            </>
          }
        >
          <p>
            <span className="font-mono text-code-key">{project.roleName}</span> {limitedText(limited)}. A query in a Read &amp; write tab could change more than{' '}
            {project.displayName}. Basaltdb still asks before a query that removes data.
          </p>
        </Dialog>
      )}
      {namingTab && (
        <SaveQueryDialog
          projectName={name}
          sql={namingTab.sql}
          initialName={suggestedName(namingTab.title)}
          onClose={() => setNaming(null)}
          onSaved={(q) => {
            setTabs((s) => tabSaved(s, namingTab.id, q));
            setNaming(null);
            toast('Saved');
          }}
        />
      )}
    </div>
  );
}
