import { ApiError } from '../../api/client';

/** What went wrong, in words: the server's own message, or that it couldn't be reached. */
export const messageOf = (e: unknown): string => (e instanceof ApiError ? e.message : 'Couldn’t reach Basalt. Check your connection, then try again.');
