import type { SavedQuery } from '@basalt/shared';
import { describe, expect, it } from 'vitest';
import { closeTab, forgetSaved, isModified, loadTabs, MAX_TABS, newTab, openSaved, renameSaved, saveTabs, tabSaved, updateTab, type TabsState } from './sql-tabs';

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
