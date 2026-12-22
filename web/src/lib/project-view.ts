import { ApiError } from '../api/client';

export type ProjectView = 'not-found' | 'error' | 'loading' | 'page';

/**
 * What ProjectLayout shows. A failed background refetch keeps the page while there is data: swapping it for an error
 * would unmount whatever is open in it (a just-reset password, say). A 404 still means the project is gone.
 */
export function projectView(q: { data: unknown; error: unknown; isPending: boolean }): ProjectView {
  if (q.error instanceof ApiError && q.error.status === 404) return 'not-found';
  if (q.data !== undefined) return 'page';
  if (q.error) return 'error';
  return q.isPending ? 'loading' : 'page';
}
