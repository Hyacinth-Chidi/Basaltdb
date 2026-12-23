import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, api, apiDownload, onUnauthenticated, setCsrfToken, setUnauthenticatedArmed } from './client';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  fetchMock.mockImplementation(async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }));
  vi.stubGlobal('fetch', fetchMock);
  setCsrfToken(null);
  setUnauthenticatedArmed(true);
});

const unauthenticated = () => new Response(JSON.stringify({ error: 'unauthenticated', message: 'Sign in to continue' }), { status: 401 });

function headersOf(call: number): Record<string, string> {
  return fetchMock.mock.calls[call]![1]!.headers as Record<string, string>;
}

describe('api', () => {
  it('adds the CSRF header to writes only', async () => {
    setCsrfToken('tok'); await api('/api/x', { method: 'POST', body: { a: 1 } }); await api('/api/y');
    expect(headersOf(0)['x-csrf-token']).toBe('tok');
    expect(fetchMock.mock.calls[0]![1]!.body).toBe('{"a":1}');
    expect(headersOf(1)['x-csrf-token']).toBeUndefined();
  });

  it('sends same-origin credentials and a JSON content type only when there is a body', async () => {
    await api('/api/auth/logout', { method: 'POST' }); await api('/api/x', { method: 'PUT', body: { b: 2 } });
    expect(fetchMock.mock.calls[0]![1]!.credentials).toBe('same-origin');
    expect(fetchMock.mock.calls[0]![1]!.method).toBe('POST');
    expect(headersOf(0)['content-type']).toBeUndefined();
    expect(fetchMock.mock.calls[0]![1]!.body).toBeUndefined();
    expect(headersOf(1)['content-type']).toBe('application/json');
  });

  it('returns the parsed JSON body', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    expect(await api('/api/healthz')).toEqual({ ok: true });
  });

  it('throws ApiError with the server code', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_credentials', message: 'Wrong username, password or code.' }), { status: 401 }));
    await expect(api('/api/auth/login', { method: 'POST' })).rejects.toMatchObject({ status: 401, code: 'invalid_credentials' });
  });

  it('falls back to http_error and the status text when the error body is not JSON', async () => {
    fetchMock.mockResolvedValueOnce(new Response('<html>Bad gateway</html>', { status: 502, statusText: 'Bad Gateway' }));
    const err = await api('/api/servers').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 502, code: 'http_error', message: 'Bad Gateway' });
  });

  it('returns undefined for 204', async () => {
    fetchMock.mockResolvedValueOnce(new Response(null, { status: 204 }));
    expect(await api('/api/auth/logout', { method: 'POST' })).toBeUndefined();
  });
  it('calls the unauthenticated handler on a 401 unauthenticated', async () => {
    const handler = vi.fn();
    onUnauthenticated(handler);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401 }));
    await expect(api('/api/projects')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(handler).toHaveBeenCalledTimes(1);
    onUnauthenticated(() => {});
  });

  it('does not call it for a 401 invalid_credentials from login', async () => {
    const handler = vi.fn();
    onUnauthenticated(handler);
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'invalid_credentials' }), { status: 401 }));
    await expect(api('/api/auth/login', { method: 'POST' })).rejects.toMatchObject({ code: 'invalid_credentials' });
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'unauthenticated' }), { status: 401 }));
    await expect(api('/api/auth/login', { method: 'POST' })).rejects.toBeInstanceOf(ApiError);
    expect(handler).not.toHaveBeenCalled();
    onUnauthenticated(() => {});
  });

  it('calls the handler once for a burst of 401s, and again only once re-armed by a signed-in session', async () => {
    const handler = vi.fn();
    onUnauthenticated(handler);
    fetchMock.mockImplementation(async () => unauthenticated());
    await Promise.allSettled([api('/api/servers', { background: true }), api('/api/projects', { background: true }), api('/api/health/vps')]);
    expect(handler).toHaveBeenCalledTimes(1);
    await expect(api('/api/servers')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(handler).toHaveBeenCalledTimes(1);
    setUnauthenticatedArmed(true);
    await expect(api('/api/servers')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(handler).toHaveBeenCalledTimes(2);
    onUnauthenticated(() => {});
  });

  it('stays quiet while disarmed (a deliberate logout)', async () => {
    const handler = vi.fn();
    onUnauthenticated(handler);
    setUnauthenticatedArmed(false);
    fetchMock.mockImplementation(async () => unauthenticated());
    await expect(api('/api/auth/logout', { method: 'POST' })).rejects.toMatchObject({ status: 401 });
    await expect(api('/api/servers', { background: true })).rejects.toMatchObject({ status: 401 });
    expect(handler).not.toHaveBeenCalled();
    onUnauthenticated(() => {});
  });

  it('does not call it for the setup flow, which shows its own errors', async () => {
    const handler = vi.fn();
    onUnauthenticated(handler);
    fetchMock.mockImplementation(async () => unauthenticated());
    await expect(api('/api/setup/verify-totp', { method: 'POST', body: { code: '123456' } })).rejects.toMatchObject({ code: 'unauthenticated' });
    await expect(api('/api/setup/recovery-kit')).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(handler).not.toHaveBeenCalled();
    onUnauthenticated(() => {});
  });

  it('passes an abort signal through to fetch', async () => {
    const ctrl = new AbortController();
    await api('/api/servers', { background: true, signal: ctrl.signal });
    expect(fetchMock.mock.calls[0]![1]!.signal).toBe(ctrl.signal);
  });

  it('sends x-basalt-background only when asked', async () => {
    await api('/api/servers', { background: true }); await api('/api/servers');
    expect(headersOf(0)['x-basalt-background']).toBe('1');
    expect(headersOf(1)['x-basalt-background']).toBeUndefined();
  });
});

describe('ApiError.body', () => {
  it('carries the whole error body, so a page can read its extra fields', async () => {
    const body = { error: 'needs_confirmation', message: 'Type the project name.', guard: { hits: [], latestBackupAt: null } };
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify(body), { status: 409 }));
    const err = await api('/api/x', { method: 'POST', body: {} }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).body).toEqual(body);
  });
});

describe('apiDownload', () => {
  it('posts with the CSRF header and returns the file with the name the server gave it', async () => {
    setCsrfToken('tok');
    fetchMock.mockResolvedValueOnce(new Response('a\r\n1\r\n', {
      status: 200, headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="shop-20261223-1000.csv"' },
    }));
    const { blob, filename } = await apiDownload('/api/x/export', { sql: 'select 1', format: 'csv' });
    expect(filename).toBe('shop-20261223-1000.csv');
    expect(await blob.text()).toBe('a\r\n1\r\n');
    expect(headersOf(0)['x-csrf-token']).toBe('tok');
    expect(fetchMock.mock.calls[0]![1]!.method).toBe('POST');
    expect(fetchMock.mock.calls[0]![1]!.body).toBe('{"sql":"select 1","format":"csv"}');
  });

  it('throws ApiError with the server code, and reports an ended session like any other request', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ error: 'not_exportable', message: 'Export runs one SELECT.' }), { status: 400 }));
    await expect(apiDownload('/api/x/export', {})).rejects.toMatchObject({ status: 400, code: 'not_exportable', message: 'Export runs one SELECT.' });
    const handler = vi.fn();
    onUnauthenticated(handler);
    fetchMock.mockResolvedValueOnce(unauthenticated());
    await expect(apiDownload('/api/x/export', {})).rejects.toMatchObject({ status: 401 });
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
