import type {
  AuditPage,
  NewProjectOptions,
  ProjectDetail,
  ProjectOverview,
  ProjectSummary,
  ServerView,
  SessionInfo,
  SettingsView,
  VpsStats,
} from '@basalt/shared';
import {
  queryOptions,
  useInfiniteQuery,
  useQuery,
  type UseInfiniteQueryResult,
  type InfiniteData,
  type UseQueryResult,
} from '@tanstack/react-query';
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
  return useQuery({ queryKey: ['servers'], queryFn: () => api<ServerView[]>('/api/servers', { background: true }), refetchInterval: 15_000 });
}

export function useVpsStats(): UseQueryResult<VpsStats> {
  return useQuery({ queryKey: ['vps-stats'], queryFn: () => api<VpsStats>('/api/health/vps', { background: true }), refetchInterval: 10_000 });
}

export function useProjects(): UseQueryResult<ProjectSummary[]> {
  return useQuery({
    queryKey: ['projects'],
    queryFn: () => api<ProjectSummary[]>('/api/projects', { background: true }),
    refetchInterval: 15_000,
  });
}

export function useProject(name: string): UseQueryResult<ProjectDetail> {
  return useQuery({ queryKey: ['project', name], queryFn: () => api<ProjectDetail>(`/api/projects/${encodeURIComponent(name)}`) });
}

export function useProjectOverview(name: string): UseQueryResult<ProjectOverview> {
  return useQuery({
    queryKey: ['project', name, 'overview'],
    queryFn: () => api<ProjectOverview>(`/api/projects/${encodeURIComponent(name)}/overview`, { background: true }),
    refetchInterval: 30_000,
  });
}

export function useNewProjectOptions(): UseQueryResult<NewProjectOptions> {
  return useQuery({ queryKey: ['new-project-options'], queryFn: () => api<NewProjectOptions>('/api/projects/new-options') });
}

export function useSettings(): UseQueryResult<SettingsView> {
  return useQuery({ queryKey: ['settings'], queryFn: () => api<SettingsView>('/api/settings') });
}

/** Newest first; each next page continues before the previous page's `nextBefore`. */
export function useAuditLog(): UseInfiniteQueryResult<InfiniteData<AuditPage, number | null>> {
  return useInfiniteQuery({
    queryKey: ['audit'],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => api<AuditPage>(pageParam === null ? '/api/audit' : `/api/audit?before=${pageParam}`),
    getNextPageParam: (last) => last.nextBefore,
  });
}
