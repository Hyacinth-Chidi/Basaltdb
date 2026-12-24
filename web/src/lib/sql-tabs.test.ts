import type { SavedQuery } from '@basalt/shared';
import { describe, expect, it } from 'vitest';
import { closeTab, forgetSaved, isModified, loadTabs, MAX_TABS, newTab, openSaved, renameSaved, saveTabs, syncTabs, tabSaved, updateTab, type TabsState } from './sql-tabs';

function memoryStorage(): Storage {
  const m = new Map<string, string>();
  return {
    get length() { return m.size; },
    clear: () => m.clear(),
    getItem: (k) => m.get(k) ?? null,
    key: (i) => [...m.keys()][i] ?? null,
    removeItem: (k) => { m.delete(k); },
    setItem: (k, v) => { m.set(k, String(v)); },
  };
}
const fresh = { title: 'Untitled 1', sql: '', readOnly: false, savedQueryId: null, savedSql: null };
const saved = (id: number, name: string, sql: string): SavedQuery => ({ id, name, sql, createdAt: '2026-12-23T10:00:00Z', updatedAt: '2026-12-23T10:00:00Z' });

describe('sql tabs', () => {
  it('missing or broken storage gives one empty Read & write tab', () => {
    const storage = memoryStorage();
    for (const raw of [null, '{not json', '{"tabs":[],"activeId":"x"}', '{"tabs":[{"id":1}],"activeId":1}']) {
      if (raw === null) storage.removeItem('basalt.sqlTabs.v1.shop'); else storage.setItem('basalt.sqlTabs.v1.shop', raw);
      const s = loadTabs('shop', storage);
      expect(s.tabs).toEqual([{ id: expect.any(String), ...fresh }]);
      expect(s.activeId).toBe(s.tabs[0]!.id);
    }
  });

  it('new tabs number the lowest free Untitled', () => {
    let s = loadTabs('shop', memoryStorage());
    s = newTab(s);
    s = newTab(s);
    expect(s.tabs.map((t) => t.title)).toEqual(['Untitled 1', 'Untitled 2', 'Untitled 3']);
    expect(s.activeId).toBe(s.tabs[2]!.id);
    s = closeTab(s, s.tabs[1]!.id);
    s = newTab(s, { sql: 'select 1', readOnly: true });
    expect(s.tabs.map((t) => t.title)).toEqual(['Untitled 1', 'Untitled 3', 'Untitled 2']);
    expect(s.tabs[2]).toMatchObject({ sql: 'select 1', readOnly: true });
  });

  it('closing the last tab leaves a fresh one', () => {
    let s = loadTabs('shop', memoryStorage());
    s = updateTab(s, s.activeId, { sql: 'select 1', title: 'Mine' });
    const only = s.tabs[0]!.id;
    s = closeTab(s, only);
    expect(s.tabs).toEqual([{ id: expect.any(String), ...fresh }]);
    expect(s.tabs[0]!.id).not.toBe(only);
    expect(s.activeId).toBe(s.tabs[0]!.id);
    // Closing the active tab activates its neighbour.
    s = newTab(newTab(s));
    const [a, b, c] = s.tabs;
    s = closeTab({ ...s, activeId: b!.id }, b!.id);
    expect(s.activeId).toBe(c!.id);
    s = closeTab(s, c!.id);
    expect(s.activeId).toBe(a!.id);
  });

  it('the 21st tab is refused', () => {
    let s = loadTabs('shop', memoryStorage());
    while (s.tabs.length < MAX_TABS) s = newTab(s);
    expect(MAX_TABS).toBe(20);
    expect(newTab(s)).toBe(s);
    expect(openSaved(s, saved(9, 'Nine', 'select 9'))).toBe(s);
  });

  it('openSaved focuses an open tab', () => {
    let s = loadTabs('shop', memoryStorage());
    s = openSaved(s, saved(5, 'Unpaid invoices', 'select * from invoices'));
    const opened = s.tabs[1]!;
    expect(opened).toMatchObject({ title: 'Unpaid invoices', sql: 'select * from invoices', savedQueryId: 5, savedSql: 'select * from invoices', readOnly: false });
    expect(s.activeId).toBe(opened.id);
    expect(isModified(opened)).toBe(false);
    s = { ...s, activeId: s.tabs[0]!.id };
    const again = openSaved(s, saved(5, 'Unpaid invoices', 'select * from invoices'));
    expect(again.tabs).toHaveLength(2);
    expect(again.activeId).toBe(opened.id);
    expect(isModified(updateTab(again, opened.id, { sql: 'select 1' }).tabs[1]!)).toBe(true);
    expect(isModified(again.tabs[0]!)).toBe(false);
    expect(isModified({ ...again.tabs[0]!, sql: ' x ' })).toBe(true);
  });

  it('tabs round-trip through storage per project', () => {
    const storage = memoryStorage();
    let s: TabsState = loadTabs('shop', storage);
    s = updateTab(newTab(s, { sql: 'select 2' }), s.tabs[0]!.id, { readOnly: true });
    saveTabs('shop', s, storage);
    expect(storage.getItem('basalt.sqlTabs.v1.shop')).not.toBeNull();
    expect(loadTabs('shop', storage)).toEqual(s);
    expect(loadTabs('blog', storage).tabs).toEqual([{ id: expect.any(String), ...fresh }]);
  });

  it('a saved tab follows its saved query, and later typing counts as a change', () => {
    let s = newTab(loadTabs('shop', memoryStorage()), { sql: 'select 1' });
    const id = s.activeId;
    // The text moved on while the save was on its way: what was saved is what the server says.
    s = updateTab(s, id, { sql: 'select 12' });
    s = tabSaved(s, id, saved(7, 'One', 'select 1'));
    const tab = s.tabs.find((t) => t.id === id)!;
    expect(tab).toMatchObject({ title: 'One', sql: 'select 12', savedQueryId: 7, savedSql: 'select 1' });
    expect(isModified(tab)).toBe(true);
    s = renameSaved(s, saved(7, 'Uno', 'select 1'));
    expect(s.tabs.map((t) => t.title)).toEqual(['Untitled 1', 'Uno']);
  });

  it('deleting a saved query keeps the open text, as unsaved work', () => {
    let s = openSaved(loadTabs('shop', memoryStorage()), saved(7, 'One', 'select 1'));
    s = forgetSaved(s, 7);
    expect(s.tabs[1]).toMatchObject({ title: 'One', sql: 'select 1', savedQueryId: null, savedSql: null });
    expect(isModified(s.tabs[1]!)).toBe(true);
  });
});

describe('two windows on one project', () => {
  /** A window as the page keeps it: what it shows, and what it last knew the browser to hold. */
  function open(storage: Storage) {
    const w = { state: loadTabs('shop', storage), base: null as TabsState | null };
    w.base = w.state;
    const sync = () => { const r = syncTabs('shop', w.base!, w.state, storage); w.base = r.base; w.state = r.state; };
    sync();
    return { get state() { return w.state; }, sync, change: (f: (s: TabsState) => TabsState) => { w.state = f(w.state); sync(); } };
  }
  const texts = (s: TabsState) => s.tabs.map((t) => t.sql);

  it('each keeps the tabs and text the other added', () => {
    const storage = memoryStorage();
    const a = open(storage);
    a.change((s) => updateTab(s, s.activeId, { sql: 'select 1' }));
    const b = open(storage);
    a.change((s) => newTab(s, { sql: 'from a' }));
    b.change((s) => newTab(s, { sql: 'from b' }));       // b hasn't heard of a's tab yet
    a.sync();
    expect(texts(a.state)).toEqual(['select 1', 'from a', 'from b']);
    expect(texts(b.state)).toEqual(['select 1', 'from a', 'from b']);
    expect(texts(loadTabs('shop', storage))).toEqual(['select 1', 'from a', 'from b']);
  });

  it('typing in one tab leaves what the other window typed in another', () => {
    const storage = memoryStorage();
    const a = open(storage);
    a.change((s) => newTab(s, {}));
    const b = open(storage);
    const [first, second] = a.state.tabs;
    a.change((s) => updateTab(s, first!.id, { sql: 'select a' }));
    b.change((s) => updateTab(s, second!.id, { sql: 'select b' }));
    a.sync();
    expect(texts(a.state)).toEqual(['select a', 'select b']);
    expect(texts(b.state)).toEqual(['select a', 'select b']);
  });

  it('a tab closed in one window closes in the other, unless it was changed there meanwhile', () => {
    const storage = memoryStorage();
    const a = open(storage);
    a.change((s) => newTab(s, { sql: 'two' }));
    a.change((s) => newTab(s, { sql: 'three' }));
    const b = open(storage);
    const [, two, three] = a.state.tabs;
    a.change((s) => closeTab(closeTab(s, two!.id), three!.id));
    b.change((s) => updateTab(s, three!.id, { sql: 'three, edited' }));
    expect(texts(b.state)).toEqual(['', 'three, edited']);
    a.sync();
    expect(texts(a.state)).toEqual(['', 'three, edited']);
  });

  it('each window keeps its own active tab, and an unchanged one writes nothing', () => {
    const storage = memoryStorage();
    const a = open(storage);
    a.change((s) => newTab(s, { sql: 'two' }));
    const b = open(storage);
    b.change((s) => ({ ...s, activeId: s.tabs[0]!.id }));
    let writes = 0;
    const counting = { ...memoryStorage(), getItem: storage.getItem, setItem: () => { writes++; } } as Storage;
    a.sync();
    expect(a.state.activeId).toBe(a.state.tabs[1]!.id);
    expect(b.state.activeId).toBe(b.state.tabs[0]!.id);
    const before = a.state;
    const again = syncTabs('shop', a.state, a.state, counting);
    expect(again.state).toBe(before);
    expect(writes).toBe(0);
  });

  it('storage that was cleared, or can’t be written, never costs the open tabs', () => {
    const storage = memoryStorage();
    const a = open(storage);
    a.change((s) => updateTab(s, s.activeId, { sql: 'select 1' }));
    storage.clear();
    a.sync();
    expect(texts(a.state)).toEqual(['select 1']);
    const full = { getItem: storage.getItem, setItem: () => { throw new Error('quota'); } } as unknown as Storage;
    const typed = updateTab(a.state, a.state.activeId, { sql: 'select 12' });
    const r = syncTabs('shop', a.state, typed, full);
    const next = syncTabs('shop', r.base, r.state, full);
    expect(texts(next.state)).toEqual(['select 12']);
  });
});

describe('a login shared with other databases', () => {
  it('starts every fresh tab read-only, and leaves kept ones alone', () => {
    const storage = memoryStorage();
    let s = loadTabs('shop', storage, true);
    expect(s.tabs[0]!.readOnly).toBe(true);
    s = closeTab(s, s.tabs[0]!.id, true);
    expect(s.tabs[0]!.readOnly).toBe(true);
    s = openSaved(s, { id: 1, name: 'q', sql: 'select 1', createdAt: '', updatedAt: '' }, true);
    expect(s.tabs.at(-1)!.readOnly).toBe(true);
    saveTabs('shop', updateTab(s, s.activeId, { readOnly: false }), storage);
    expect(loadTabs('shop', storage, true).tabs.at(-1)!.readOnly).toBe(false);
  });
});
