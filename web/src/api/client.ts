import type { ApiErrorBody } from '@basalt/shared';

/**
 * A non-2xx response. `code` is the server's `error` field, or `http_error` when the body isn't an API error.
 * `body` is the whole parsed body: some errors carry more than a message (the SQL editor's guard report).
 */
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string, public body?: unknown) {
    super(message);
    this.name = 'ApiError';
  }
}

type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

let csrfToken: string | null = null;

/** Set from `GET /api/auth/session` (and login/setup responses); sent as `x-csrf-token` on every write. */
export function setCsrfToken(token: string | null): void {
  csrfToken = token;
}

function isErrorBody(value: unknown): value is Partial<ApiErrorBody> {
  return typeof value === 'object' && value !== null;
}

async function readJson(res: Response): Promise<unknown> {
  const text = await res.text();
  if (text === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

let unauthenticatedHandler: (() => void) | null = null;
/** Cleared by the first 401 (later ones are the same ended session) and by a deliberate logout. */
let unauthenticatedArmed = true;
/** Their 401s are not a signed-in session that ended: login's are wrong credentials, setup's show inline. */
const OWN_401 = /^\/api\/(?:auth\/login$|setup\/)/;

/** Registers the single handler for a 401 `unauthenticated` (replacing any earlier one, so StrictMode/HMR can't stack them). */
export function onUnauthenticated(handler: () => void): void {
  unauthenticatedHandler = handler;
}

/** Re-arms the handler (a signed-in session was fetched) or silences it (a deliberate logout is under way). */
export function setUnauthenticatedArmed(armed: boolean): void {
  unauthenticatedArmed = armed;
}

/** The error a non-2xx response stands for; an ended session is reported to the handler on the way. */
async function failure(path: string, res: Response): Promise<ApiError> {
  const data = await readJson(res);
  const body = isErrorBody(data) ? data : {};
  if (res.status === 401 && body.error === 'unauthenticated' && !OWN_401.test(path) && unauthenticatedArmed) {
    unauthenticatedArmed = false;
    unauthenticatedHandler?.();
  }
  return new ApiError(
    res.status,
    typeof body.error === 'string' ? body.error : 'http_error',
    typeof body.message === 'string' ? body.message : res.statusText || `Request failed with status ${res.status}`,
    data,
  );
}

export async function api<T>(
  path: string,
  init: {
    method?: Method; body?: unknown;
    /** A poll: the server must not extend the session. */ background?: boolean;
    /** Aborts the request (TanStack Query's, so cancelling a query cancels its request). */ signal?: AbortSignal;
  } = {},
): Promise<T> {
  const method = init.method ?? 'GET';
  // A plain object, not a Headers instance (ruling R10).
  const headers: Record<string, string> = { accept: 'application/json' };
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.background) headers['x-basalt-background'] = '1';
  if (method !== 'GET' && csrfToken !== null) headers['x-csrf-token'] = csrfToken;

  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers,
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
    signal: init.signal,
  });

  if (res.status === 204) return undefined as T;
  if (!res.ok) throw await failure(path, res);
  return (await readJson(res)) as T;
}

/** POSTs and returns the file the server answers with, under the name it gave it. */
export async function apiDownload(path: string, body: unknown): Promise<{ blob: Blob; filename: string }> {
  const headers: Record<string, string> = { accept: '*/*', 'content-type': 'application/json' };
  if (csrfToken !== null) headers['x-csrf-token'] = csrfToken;
  const res = await fetch(path, { method: 'POST', credentials: 'same-origin', headers, body: JSON.stringify(body) });
  if (!res.ok) throw await failure(path, res);
  const filename = /filename="([^"]+)"/.exec(res.headers.get('content-disposition') ?? '')?.[1] ?? 'download';
  return { blob: await res.blob(), filename };
}
