import { describe, expect, it } from 'vitest';
import { isPaletteKey, matchItems, type PaletteItem } from './palette';

const items: PaletteItem[] = [
  { id: 'a', group: 'shop-api', label: 'Backups' },
  { id: 'b', group: 'Projects', label: 'shop-api', hint: 'Shop API' },
  { id: 'c', group: 'Projects', label: 'blog' },
  { id: 'd', group: 'Tables', label: 'order_items' },
  { id: 'e', group: 'Tables', label: 'reorders' },
  { id: 'f', group: 'Tables', label: 'orders' },
  { id: 'g', group: 'Settings', label: 'Backups' },
];
const ids = (q: string, max?: number) => matchItems(items, q, max).map((i) => i.id);

describe('matchItems', () => {
  it('shows everything, in order, before anything is typed', () => {
    expect(ids('  ')).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(ids('', 2)).toEqual(['a', 'b']);
  });
  it('puts the best match first and keeps the order otherwise', () => {
    expect(ids('orders')).toEqual(['f', 'e']);
    expect(ids('order')).toEqual(['d', 'f', 'e']);
    expect(ids('items')).toEqual(['d']);
    expect(ids('BACK')).toEqual(['a', 'g']);
  });
  it('finds by group and hint, with every word', () => {
    expect(ids('settings backups')).toEqual(['g']);
    // The project itself, then its pages.
    expect(ids('shop api')).toEqual(['b', 'a']);
    expect(ids('zzz')).toEqual([]);
  });
});

describe('isPaletteKey', () => {
  const key = (o: Partial<KeyboardEvent>) => isPaletteKey({ key: 'k', ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...o });
  it('is Ctrl K or ⌘K, nothing else', () => {
    expect(key({ ctrlKey: true })).toBe(true);
    expect(key({ metaKey: true, key: 'K' })).toBe(true);
    expect(key({})).toBe(false);
    expect(key({ ctrlKey: true, altKey: true })).toBe(false);
    expect(key({ ctrlKey: true, shiftKey: true })).toBe(false);
    expect(key({ ctrlKey: true, key: 'j' })).toBe(false);
  });
});
