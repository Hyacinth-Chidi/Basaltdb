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

function single(): TabsState {
  const tab = blank([]);
  return { tabs: [tab], activeId: tab.id };
}

function isTab(v: unknown): v is SqlTab {
  if (typeof v !== 'object' || v === null) return false;
  const t = v as Record<string, unknown>;
  return typeof t.id === 'string' && typeof t.title === 'string' && typeof t.sql === 'string' && typeof t.readOnly === 'boolean'
    && (t.savedQueryId === null || typeof t.savedQueryId === 'number') && (t.savedSql === null || typeof t.savedSql === 'string');
}

/** The project's open tabs from the browser; anything missing, broken or empty gives one empty Read & write tab. */
export function loadTabs(project: string, storage: Storage): TabsState {
  try {
    const raw = storage.getItem(storageKey(project));
    if (raw === null) return single();
    const parsed = JSON.parse(raw) as { tabs?: unknown; activeId?: unknown };
    if (!Array.isArray(parsed.tabs) || parsed.tabs.length === 0 || !parsed.tabs.every(isTab)) return single();
    const tabs = parsed.tabs.slice(0, MAX_TABS).map((t) => ({
      id: t.id, title: t.title, sql: t.sql, readOnly: t.readOnly, savedQueryId: t.savedQueryId, savedSql: t.savedSql,
    }));
    const activeId = tabs.some((t) => t.id === parsed.activeId) ? (parsed.activeId as string) : tabs[0]!.id;
    return { tabs, activeId };
  } catch {
    return single();
  }
}

/** Keeps the tabs in the browser; a full or blocked storage is ignored (the tabs live on in memory). */
export function saveTabs(project: string, state: TabsState, storage: Storage): void {
  try {
    storage.setItem(storageKey(project), JSON.stringify(state));
  } catch {
    // Storage full or disabled: nothing to do.
  }
}

/** Opens a tab after the others and focuses it. At 20 tabs nothing changes. */
export function newTab(s: TabsState, init?: Partial<SqlTab>): TabsState {
  if (s.tabs.length >= MAX_TABS) return s;
  const tab = blank(s.tabs, init);
  return { tabs: [...s.tabs, tab], activeId: tab.id };
}

/** Closes a tab, focusing the one after it (or before, at the end). Closing the last tab leaves a fresh one. */
export function closeTab(s: TabsState, id: string): TabsState {
  const i = s.tabs.findIndex((t) => t.id === id);
  if (i === -1) return s;
  const tabs = s.tabs.filter((t) => t.id !== id);
  if (tabs.length === 0) return single();
  if (s.activeId !== id) return { tabs, activeId: s.activeId };
  return { tabs, activeId: (tabs[i] ?? tabs[i - 1])!.id };
}

export function updateTab(s: TabsState, id: string, patch: Partial<SqlTab>): TabsState {
  return { ...s, tabs: s.tabs.map((t) => (t.id === id ? { ...t, ...patch, id: t.id } : t)) };
}

/** Focuses the tab already showing this saved query, or opens it in a new one. */
export function openSaved(s: TabsState, q: SavedQuery): TabsState {
  const open = s.tabs.find((t) => t.savedQueryId === q.id);
  if (open) return { ...s, activeId: open.id };
  return newTab(s, { title: q.name, sql: q.sql, savedQueryId: q.id, savedSql: q.sql });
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
