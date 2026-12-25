import type { SessionInfo } from '@basalt/shared';
import { QueryClient, QueryObserver, focusManager } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { api, onUnauthenticated, setUnauthenticatedArmed } from '../api/client';
import { sessionQuery } from '../api/queries';
import { performLogout, resumeAfterLogout } from './logout';

// TanStack Query runs no refetchInterval where `window` is undefined (its server mode), and decides that on import.
vi.hoisted(() => {
  (globalThis as { window?: unknown }).window ??= globalThis;
});

const fetchMock = vi.fn<typeof fetch>();
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const unauthenticated = () => json({ error: 'unauthenticated', message: 'Sign in to continue' }, 401);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let client: QueryClient;
let unsubscribe: () => void = () => {};
const handler = vi.fn();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  handler.mockReset();
  onUnauthenticated(handler);
  setUnauthenticatedArmed(true);
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(() => {
  unsubscribe();
  resumeAfterLogout();
  client.clear();
  onUnauthenticated(() => {});
});

/** A 20 ms poll of /api/servers, like useServers (whose interval is 15 s). */
function poll(): void {
  const observer = new QueryObserver(client, {
    queryKey: ['servers'],
    queryFn: ({ signal }) => api('/api/servers', { background: true, signal }),
    refetchInterval: 20,
  });
  unsubscribe = observer.subscribe(() => {});
}

const calls = (path: string) => fetchMock.mock.calls.filter(([url]) => url === path);

describe('performLogout', () => {
  it('pauses polls and aborts the one in flight before it posts the logout', async () => {
    let inFlight: AbortSignal | undefined;
    fetchMock.mockImplementation(async (url, init) => {
      if (url === '/api/servers') {
        inFlight = init?.signal ?? undefined;
        await sleep(60);
        if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
        return json([]);
      }
      if (url === '/api/auth/logout') {
        await sleep(150); // the polls would tick 7 times meanwhile
        return new Response(null, { status: 204 });
      }
      throw new Error(`unexpected ${String(url)}`);
    });
    poll();
    await vi.waitFor(() => expect(calls('/api/servers')).toHaveLength(1));
    await performLogout(client);
    expect(calls('/api/servers')).toHaveLength(1);
    expect(inFlight?.aborted).toBe(true);
    await sleep(100);
    expect(calls('/api/servers')).toHaveLength(1); // still paused until resumeAfterLogout
    expect(focusManager.isFocused()).toBe(false);
  });

  it('a 401 from an already-ended session counts as logged out, without the session-ended handler', async () => {
    fetchMock.mockImplementation(async () => unauthenticated());
    await performLogout(client);
    expect(handler).not.toHaveBeenCalled();
  });

  it('a failed logout resumes polling and re-arms the handler', async () => {
    fetchMock.mockImplementation(async (url) => (url === '/api/auth/logout' ? json({ error: 'internal', message: 'boom' }, 500) : json([])));
    poll();
    await vi.waitFor(() => expect(calls('/api/servers')).toHaveLength(1));
    await expect(performLogout(client)).rejects.toMatchObject({ status: 500 });
    expect(focusManager.isFocused()).toBe(true);
    const before = calls('/api/servers').length;
    await vi.waitFor(() => expect(calls('/api/servers').length).toBeGreaterThan(before));
    fetchMock.mockImplementation(async () => unauthenticated());
    await expect(api('/api/projects')).rejects.toMatchObject({ status: 401 });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});

describe('the session query', () => {
  const session = (authenticated: boolean): SessionInfo => ({ setupState: 'done', authenticated, email: authenticated ? 'owner@example.com' : null, twoFactor: false, csrfToken: authenticated ? 'tok' : null });
  const fetchSession = () => client.fetchQuery({ ...sessionQuery, staleTime: 0 });

  it('re-arms the 401 handler only when it finds a signed-in session', async () => {
    setUnauthenticatedArmed(false);
    fetchMock.mockImplementation(async () => json(session(false)));
    await fetchSession();
    fetchMock.mockImplementation(async () => unauthenticated());
    await expect(api('/api/projects')).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();

    fetchMock.mockImplementation(async () => json(session(true)));
    await fetchSession();
    fetchMock.mockImplementation(async () => unauthenticated());
    await expect(api('/api/projects')).rejects.toMatchObject({ status: 401 });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
