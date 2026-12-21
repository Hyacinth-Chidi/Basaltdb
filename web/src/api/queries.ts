import type { ServerView, SessionInfo, VpsStats } from '@basalt/shared';
import { queryOptions, useQuery, type UseQueryResult } from '@tanstack/react-query';
import { api, setCsrfToken } from './client';

/**
 * The current session. Fetching it also stores the CSRF token for later writes.
 * After setup, login or logout, invalidate `['session']` so the routing gate sees the change.
 */
export const sessionQuery = queryOptions({
  queryKey: ['session'] as const,
  queryFn: async (): Promise<SessionInfo> => {
    const session = await api<SessionInfo>('/api/auth/session');
    setCsrfToken(session.csrfToken);
    return session;
  },
});

export function useSessionInfo(): UseQueryResult<SessionInfo> {
  return useQuery(sessionQuery);
}

export function useServers(): UseQueryResult<ServerView[]> {
  return useQuery({ queryKey: ['servers'], queryFn: () => api<ServerView[]>('/api/servers'), refetchInterval: 15_000 });
}

export function useVpsStats(): UseQueryResult<VpsStats> {
  return useQuery({ queryKey: ['vps-stats'], queryFn: () => api<VpsStats>('/api/health/vps'), refetchInterval: 10_000 });
}
