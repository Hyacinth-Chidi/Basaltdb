import { ApiError } from '../../api/client';

/** What went wrong, in words: the server's own message, or that it couldn't be reached. */
export const messageOf = (e: unknown): string => (e instanceof ApiError ? e.message : 'Couldn’t reach Basaltdb. Check your connection, then try again.');

/**
 * Why a run gave no result. Basalt refuses a run before it starts, with a message of its own; without an answer from
 * Basalt (or with an unexpected fault) a Read & write run may have finished, and "try again" could do it twice.
 */
export function runFailure(e: unknown, readOnly: boolean): string {
  const refused = e instanceof ApiError && !(e.status >= 500 && (e.code === 'http_error' || e.code === 'internal'));
  if (readOnly || refused) return messageOf(e);
  return 'Basaltdb didn’t answer, so this run may or may not have been kept. Check your data before you run it again.';
}
