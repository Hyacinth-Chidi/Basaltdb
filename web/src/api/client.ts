import type { ApiErrorBody } from '@basalt/shared';

/** A non-2xx response. `code` is the server's `error` field, or `http_error` when the body isn't an API error. */
export class ApiError extends Error {
  constructor(public status: number, public code: string, message: string) {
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

/** Registers the single handler for a 401 `unauthenticated` (replacing any earlier one, so StrictMode/HMR can't stack them). */
export function onUnauthenticated(handler: () => void): void {
  unauthenticatedHandler = handler;
}

export async function api<T>(
  path: string,
  init: { method?: Method; body?: unknown; /** A poll: the server must not extend the session. */ background?: boolean } = {},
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
  });

  if (res.status === 204) return undefined as T;
  const data = await readJson(res);
  if (!res.ok) {
    const body = isErrorBody(data) ? data : {};
    if (res.status === 401 && body.error === 'unauthenticated' && path !== '/api/auth/login') unauthenticatedHandler?.();
    throw new ApiError(
      res.status,
      typeof body.error === 'string' ? body.error : 'http_error',
      typeof body.message === 'string' ? body.message : res.statusText || `Request failed with status ${res.status}`,
    );
  }
  return data as T;
}
