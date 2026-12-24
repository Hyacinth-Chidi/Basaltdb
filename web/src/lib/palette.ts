/** One place Ctrl K can go. `hint` is shown beside it and can be searched too. */
export interface PaletteItem { id: string; group: string; label: string; hint?: string }

const words = (s: string): string[] => s.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);

/** How well an item answers the search: lower is better, null is not at all. Every word typed must be found. */
function rank(item: PaletteItem, query: string): number | null {
  const label = item.label.toLowerCase();
  const hint = (item.hint ?? '').toLowerCase();
  if (label === query || hint === query) return 0;
  if (label.startsWith(query) || hint.startsWith(query)) return 1;
  if (words(item.label).some((w) => w.startsWith(query))) return 2;
  if (label.includes(query)) return 3;
  const all = `${label} ${hint} ${item.group.toLowerCase()}`;
  return query.split(/\s+/).every((w) => all.includes(w)) ? 4 : null;
}

/** The items to show, best first and otherwise in the order given. Without a search, all of them. */
export function matchItems<T extends PaletteItem>(items: readonly T[], query: string, max = 50): T[] {
  const q = query.trim().toLowerCase();
  if (q === '') return items.slice(0, max);
  return items
    .flatMap((item) => { const r = rank(item, q); return r === null ? [] : [{ item, r }]; })
    .sort((a, b) => a.r - b.r)
    .slice(0, max)
    .map(({ item }) => item);
}

/** Ctrl K, or ⌘K on a Mac. AltGr sends Ctrl + Alt, so Alt never counts. */
export const isPaletteKey = (e: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'shiftKey'>): boolean =>
  e.key.toLowerCase() === 'k' && (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey;
