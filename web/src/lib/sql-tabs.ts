import type { SavedQuery } from '@basalt/shared';

/** One editor tab. `savedSql` is the saved query's text as last saved, so the tab knows when it differs. */
export interface SqlTab { id: string; title: string; sql: string; readOnly: boolean; savedQueryId: number | null; savedSql: string | null }
export interface TabsState { tabs: SqlTab[]; activeId: string }

export const MAX_TABS = 20;

const storageKey = (project: string) => `basalt.sqlTabs.v1.${project}`;

/** A random id for a tab or a run; a run's id must match the server's `^[A-Za-z0-9_-]{8,64}$`. */
export function makeId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `t${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
}

function lowestFreeTitle(tabs: SqlTab[]): string {
  const used = new Set(tabs.map((t) => t.title));
  let n = 1;
  while (used.has(`Untitled ${n}`)) n++;
  return `Untitled ${n}`;
}

function blank(tabs: SqlTab[], init: Partial<SqlTab> = {}): SqlTab {
  return { id: makeId(), title: lowestFreeTitle(tabs), sql: '', readOnly: false, savedQueryId: null, savedSql: null, ...init };
}

function single(readOnly = false): TabsState {
  const tab = blank([], { readOnly });
  return { tabs: [tab], activeId: tab.id };
}

function isTab(v: unknown): v is SqlTab {
  if (typeof v !== 'object' || v === null) return false;
  const t = v as Record<string, unknown>;
  return typeof t.id === 'string' && typeof t.title === 'string' && typeof t.sql === 'string' && typeof t.readOnly === 'boolean'
    && (t.savedQueryId === null || typeof t.savedQueryId === 'number') && (t.savedSql === null || typeof t.savedSql === 'string');
}

/** The project's open tabs from the browser, or null when they are missing, broken or empty. */
function readTabs(project: string, storage: Storage): TabsState | null {
  try {
    const raw = storage.getItem(storageKey(project));
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as { tabs?: unknown; activeId?: unknown };
    if (!Array.isArray(parsed.tabs) || parsed.tabs.length === 0 || !parsed.tabs.every(isTab)) return null;
    const tabs = parsed.tabs.slice(0, MAX_TABS).map((t) => ({
      id: t.id, title: t.title, sql: t.sql, readOnly: t.readOnly, savedQueryId: t.savedQueryId, savedSql: t.savedSql,
    }));
    const activeId = tabs.some((t) => t.id === parsed.activeId) ? (parsed.activeId as string) : tabs[0]!.id;
    return { tabs, activeId };
  } catch {
    return null;
  }
}

/** The project's open tabs from the browser; without any, one empty tab: Read & write, unless `readOnly`. */
export function loadTabs(project: string, storage: Storage, readOnly = false): TabsState {
  return readTabs(project, storage) ?? single(readOnly);
}

/** Keeps the tabs in the browser. False when its storage is full or blocked: the tabs live on in memory. */
export function saveTabs(project: string, state: TabsState, storage: Storage): boolean {
  try {
    storage.setItem(storageKey(project), JSON.stringify(state));
    return true;
  } catch {
    return false;
  }
}

/** Whether a storage event is about this project's tabs. */
export const isTabsKey = (project: string, key: string | null): boolean => key === storageKey(project);

const sameTab = (a: SqlTab, b: SqlTab): boolean =>
  a.id === b.id && a.title === b.title && a.sql === b.sql && a.readOnly === b.readOnly
  && a.savedQueryId === b.savedQueryId && a.savedSql === b.savedSql;
const sameTabs = (a: SqlTab[], b: SqlTab[]): boolean => a.length === b.length && a.every((t, i) => sameTab(t, b[i]!));

/** This window's changes since `base` (opened, edited, closed), made to the tabs as another window left them. */
function mergeTabs(base: TabsState, mine: TabsState, theirs: TabsState): TabsState {
  const known = new Map(base.tabs.map((t) => [t.id, t]));
  const here = new Map(mine.tabs.map((t) => [t.id, t]));
  const there = new Set(theirs.tabs.map((t) => t.id));
  const changed = (t: SqlTab) => { const was = known.get(t.id); return !was || !sameTab(was, t); };
  const tabs = [
    ...theirs.tabs.flatMap((t) => {
      const own = here.get(t.id);
      if (!own) return known.has(t.id) ? [] : [t];           // closed here, or opened there
      return [changed(own) ? own : t];
    }),
    ...mine.tabs.filter((t) => !there.has(t.id) && changed(t)),   // opened here, or closed there but edited here since
  ];
  if (tabs.length === 0) return theirs;
  if (tabs.some((t) => t.id === mine.activeId)) return { tabs, activeId: mine.activeId };
  // The active tab was closed in the other window: the one that took its place.
  const at = mine.tabs.findIndex((t) => t.id === mine.activeId);
  return { tabs, activeId: tabs[Math.min(Math.max(at, 0), tabs.length - 1)]!.id };
}

/**
 * Brings this window's tabs and the browser's copy together, so two windows on one project don't undo each other's
 * work. `base` is what this window last knew the copy to hold: pass the returned one next time. `state` is `mine`
 * itself when nothing changed here. Each window keeps its own active tab; the last one chosen is where a new one opens.
 */
export function syncTabs(project: string, base: TabsState, mine: TabsState, storage: Storage): { base: TabsState; state: TabsState } {
  const stored = readTabs(project, storage);
  const merged = stored === null ? mine : mergeTabs(base, mine, stored);
  const state = merged.activeId === mine.activeId && sameTabs(merged.tabs, mine.tabs) ? mine : merged;
  let kept = stored?.tabs ?? state.tabs;
  if (stored === null || !sameTabs(state.tabs, stored.tabs) || state.activeId !== base.activeId) {
    if (saveTabs(project, state, storage)) kept = state.tabs;
  }
  return { base: { tabs: kept, activeId: state.activeId }, state };
}

/** Opens a tab after the others and focuses it. At 20 tabs nothing changes. */
export function newTab(s: TabsState, init?: Partial<SqlTab>): TabsState {
  if (s.tabs.length >= MAX_TABS) return s;
  const tab = blank(s.tabs, init);
  return { tabs: [...s.tabs, tab], activeId: tab.id };
}

/** Closes a tab, focusing the one after it (or before, at the end). Closing the last tab leaves a fresh one. */
export function closeTab(s: TabsState, id: string, readOnly = false): TabsState {
  const i = s.tabs.findIndex((t) => t.id === id);
  if (i === -1) return s;
  const tabs = s.tabs.filter((t) => t.id !== id);
  if (tabs.length === 0) return single(readOnly);
  if (s.activeId !== id) return { tabs, activeId: s.activeId };
  return { tabs, activeId: (tabs[i] ?? tabs[i - 1])!.id };
}

export function updateTab(s: TabsState, id: string, patch: Partial<SqlTab>): TabsState {
  return { ...s, tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch, id: t.id } : t)) };
}

/** Focuses the tab already showing this saved query, or opens it in a new one. */
export function openSaved(s: TabsState, q: SavedQuery, readOnly = false): TabsState {
  const open = s.tabs.find((t) => t.savedQueryId === q.id);
  if (open) return { ...s, activeId: open.id };
  return newTab(s, { title: q.name, sql: q.sql, savedQueryId: q.id, savedSql: q.sql, readOnly });
}

/** This tab now shows a saved query. Its text stays as typed; `savedSql` is what was really saved. */
export function tabSaved(s: TabsState, id: string, q: SavedQuery): TabsState {
  return updateTab(s, id, { title: q.name, savedQueryId: q.id, savedSql: q.sql });
}

/** A saved query got a new name: so does the tab showing it. */
export function renameSaved(s: TabsState, q: SavedQuery): TabsState {
  return { ...s, tabs: s.tabs.map((t) => (t.savedQueryId === q.id ? { ...t, title: q.name } : t)) };
}

/** A saved query is gone: a tab showing it keeps its text, as unsaved work. */
export function forgetSaved(s: TabsState, savedQueryId: number): TabsState {
  return { ...s, tabs: s.tabs.map((t) => (t.savedQueryId === savedQueryId ? { ...t, savedQueryId: null, savedSql: null } : t)) };
}

/** A saved query's tab differs from what was saved; any other tab has something in it. */
export function isModified(t: SqlTab): boolean {
  return t.savedSql !== null ? t.sql !== t.savedSql : t.sql.trim() !== '';
}
