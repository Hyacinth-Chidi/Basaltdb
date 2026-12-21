export const LOAD_MORE_FALLBACK = 'Couldn’t load more activity.';

/** What the audit log section shows: the first page decides loading / error / empty; otherwise the list. */
export function auditLogView(s: { hasData: boolean; isError: boolean; entryCount: number }): 'loading' | 'error' | 'empty' | 'list' {
  if (!s.hasData) return s.isError ? 'error' : 'loading';
  return s.entryCount === 0 ? 'empty' : 'list';
}

/** The message to show beside Load more after a failed next-page fetch, or null when there is none. */
export function loadMoreError(s: { isFetchNextPageError: boolean; message?: string }): string | null {
  return s.isFetchNextPageError ? s.message || LOAD_MORE_FALLBACK : null;
}
