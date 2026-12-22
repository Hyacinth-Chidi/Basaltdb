import { focusManager, type QueryClient } from '@tanstack/react-query';
import { ApiError, api, setUnauthenticatedArmed } from '../api/client';

/**
 * Ends the session on purpose. Polls are paused and in-flight ones aborted first: one that reached the server after
 * the logout would get a 401 (which the browser logs). The session-ended handler stays quiet until the next sign-in.
 * On success, call resumeAfterLogout once the signed-in pages are gone; on failure this resumes by itself.
 */
export async function performLogout(queryClient: QueryClient): Promise<void> {
  setUnauthenticatedArmed(false);
  // refetchInterval only ticks while the page counts as focused.
  focusManager.setFocused(false);
  try {
    await queryClient.cancelQueries({ predicate: (q) => q.queryKey[0] !== 'session' });
    try {
      await api<void>('/api/auth/logout', { method: 'POST' });
    } catch (e) {
      // A 401 means the session had already ended (idle or absolute expiry): we are logged out anyway.
      if (!(e instanceof ApiError && e.status === 401)) throw e;
    }
  } catch (e) {
    resumeAfterLogout();
    setUnauthenticatedArmed(true);
    throw e;
  }
}

/** Lets polls run again (the browser's own focus state decides once more). */
export function resumeAfterLogout(): void {
  focusManager.setFocused(undefined);
}
