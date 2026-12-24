import type {
  AdoptableDatabases,
  AuditPage,
  BackupPage,
  BackupSchedule,
  BackupScheduleRequest,
  BackupStorageRequest,
  BackupStorageView,
  BackupView,
  NightlySummary,
  NewProjectOptions,
  ProjectDetail,
  ProjectMonitoring,
  ProjectOverview,
  ProjectBackups,
  ProjectSummary,
  RestoreJobView,
  RestoreRequest,
  RunningQuery,
  SavedQuery,
  ServerView,
  SessionInfo,
  SettingsView,
  SqlExplainResult,
  SqlHistoryPage,
  SqlRunRequest,
  SqlRunResult,
  SqlSchema,
  StorageTestResult,
  TableRowsRequest,
  TableRowsResult,
  VpsStats,
} from '@basalt/shared';
import {
  queryOptions,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
  type UseInfiniteQueryResult,
  type InfiniteData,
  type UseMutationResult,
  type UseQueryResult,
} from '@tanstack/react-query';
import { api, apiDownload, setCsrfToken, setUnauthenticatedArmed } from './client';

/**
 * The current session. Fetching it also stores the CSRF token for later writes.
 * After setup, login or logout, invalidate `['session']` so the routing gate sees the change.
 */
export const sessionQuery = queryOptions({
  queryKey: ['session'] as const,
  queryFn: async (): Promise<SessionInfo> => {
    const session = await api<SessionInfo>('/api/auth/session');
    setCsrfToken(session.csrfToken);
    // Signed in (again): a later 401 is news, so the session-ended handler may run once more.
    if (session.authenticated) setUnauthenticatedArmed(true);
    return session;
  },
});

export function useSessionInfo(): UseQueryResult<SessionInfo> {
  return useQuery(sessionQuery);
}

export function useServers(): UseQueryResult<ServerView[]> {
  return useQuery({ queryKey: ['servers'], queryFn: ({ signal }) => api<ServerView[]>('/api/servers', { background: true, signal }), refetchInterval: 15_000 });
}

/** What a connected server holds, read fresh each time the dialog opens. */
export function useAdoptableDatabases(serverId: number): UseQueryResult<AdoptableDatabases> {
  return useQuery({
    queryKey: ['server', serverId, 'databases'],
    queryFn: ({ signal }) => api<AdoptableDatabases>(`/api/servers/${serverId}/databases`, { signal }),
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });
}

export function useVpsStats(): UseQueryResult<VpsStats> {
  return useQuery({ queryKey: ['vps-stats'], queryFn: ({ signal }) => api<VpsStats>('/api/health/vps', { background: true, signal }), refetchInterval: 10_000 });
}

export function useProjects(): UseQueryResult<ProjectSummary[]> {
  return useQuery({
    queryKey: ['projects'],
    queryFn: ({ signal }) => api<ProjectSummary[]>('/api/projects', { background: true, signal }),
    refetchInterval: 15_000,
  });
}

/** One project's detail. With a null name (no project open) nothing is fetched. */
export function useProject(name: string | null): UseQueryResult<ProjectDetail> {
  return useQuery({
    queryKey: ['project', name],
    queryFn: () => api<ProjectDetail>(`/api/projects/${encodeURIComponent(name ?? '')}`),
    enabled: name !== null,
  });
}

export function useProjectOverview(name: string): UseQueryResult<ProjectOverview> {
  return useQuery({
    queryKey: ['project', name, 'overview'],
    queryFn: ({ signal }) => api<ProjectOverview>(`/api/projects/${encodeURIComponent(name)}/overview`, { background: true, signal }),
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

// ---- Backups -------------------------------------------------------------------------------------------------

const backupsKey = (name: string) => ['project', name, 'backups'] as const;

/** A project's backups. Every 3 s while one is running, else every 30 s; both polls are background requests. */
export function useProjectBackups(name: string): UseQueryResult<ProjectBackups> {
  return useQuery({
    queryKey: backupsKey(name),
    queryFn: ({ signal }) => api<ProjectBackups>(`/api/projects/${encodeURIComponent(name)}/backups`, { background: true, signal }),
    refetchInterval: (query) => (query.state.data?.entries.some((e) => e.status === 'running') ? 3_000 : 30_000),
  });
}

/** Last night's result across all projects (the Projects page card). */
export function useBackupSummary(): UseQueryResult<NightlySummary> {
  return useQuery({
    queryKey: ['backups', 'summary'],
    queryFn: ({ signal }) => api<NightlySummary>('/api/backups/summary', { background: true, signal }),
    refetchInterval: 60_000,
  });
}

/** Deleted projects' and Basalt's own backups, newest first; each next page continues before `nextBefore`. */
export function useOtherBackups(): UseInfiniteQueryResult<InfiniteData<BackupPage, number | null>> {
  return useInfiniteQuery({
    queryKey: ['backups', 'other'],
    initialPageParam: null as number | null,
    queryFn: ({ pageParam }) => api<BackupPage>(pageParam === null ? '/api/backups/other' : `/api/backups/other?before=${pageParam}`),
    getNextPageParam: (last) => last.nextBefore,
  });
}

export function useBackupStorage(): UseQueryResult<BackupStorageView> {
  return useQuery({ queryKey: ['backups', 'storage'], queryFn: () => api<BackupStorageView>('/api/backups/storage') });
}

export function useBackupSchedule(): UseQueryResult<BackupSchedule> {
  return useQuery({ queryKey: ['backups', 'schedule'], queryFn: () => api<BackupSchedule>('/api/backups/schedule') });
}

/** Everything a restore changes: the source project's backups and overview, and the projects list (a new project appears). */
function refreshAfterRestore(qc: QueryClient, projectName: string | null): Promise<unknown> {
  return Promise.all([
    qc.invalidateQueries({ queryKey: ['projects'] }),
    ...(projectName === null ? [] : [qc.invalidateQueries({ queryKey: ['project', projectName] })]),
  ]);
}

/** Fetches the job; once it is no longer running, refreshes what the restore changed. */
export async function fetchRestoreJob(qc: QueryClient, id: number, projectName: string | null, signal?: AbortSignal): Promise<RestoreJobView> {
  const job = await api<RestoreJobView>(`/api/restores/${id}`, { background: true, signal });
  if (job.status !== 'running') await refreshAfterRestore(qc, projectName);
  return job;
}

/**
 * One restore, polled every 2 s until it is done or failed. With a null id nothing is fetched.
 * When the job reaches its end, the projects list and the source project's data are refreshed
 * (a restore-into-new creates its project only then). Pass the source project's name.
 */
export function useRestoreJob(id: number | null, projectName: string | null = null): UseQueryResult<RestoreJobView> {
  const qc = useQueryClient();
  return useQuery({
    queryKey: ['restore', id],
    queryFn: ({ signal }) => fetchRestoreJob(qc, id ?? 0, projectName, signal),
    enabled: id !== null,
    refetchInterval: (query) => (query.state.data?.status === 'running' || query.state.data === undefined ? 2_000 : false),
  });
}

/** What Back up now changes: the project's list (the running row), the projects list, its Overview card and the nightly card. */
export function refreshAfterBackUpNow(qc: QueryClient, name: string): Promise<unknown> {
  return Promise.all([
    qc.invalidateQueries({ queryKey: backupsKey(name) }),
    qc.invalidateQueries({ queryKey: ['projects'] }),
    qc.invalidateQueries({ queryKey: ['project', name, 'overview'] }),
    qc.invalidateQueries({ queryKey: ['backups', 'summary'] }),
  ]);
}

/** Back up now. Refreshes that project's list at once, so the running row shows. */
export function useBackUpNow(name: string): UseMutationResult<BackupView, Error, void> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api<BackupView>(`/api/projects/${encodeURIComponent(name)}/backups`, { method: 'POST' }),
    onSettled: () => refreshAfterBackUpNow(qc, name),
  });
}

export function useSaveBackupStorage(): UseMutationResult<void, Error, BackupStorageRequest> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body) => api<void>('/api/backups/storage', { method: 'PUT', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: ['backups'] }),
  });
}

/** Tries cloud settings without saving them. Always resolves with `ok` and a message. */
export function useTestBackupStorage(): UseMutationResult<StorageTestResult, Error, BackupStorageRequest> {
  return useMutation({ mutationFn: (body) => api<StorageTestResult>('/api/backups/storage/test', { method: 'POST', body }) });
}

export function useSaveBackupSchedule(): UseMutationResult<void, Error, BackupScheduleRequest> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body) => api<void>('/api/backups/schedule', { method: 'PUT', body }),
    onSuccess: () => Promise.all([qc.invalidateQueries({ queryKey: ['backups'] }), qc.invalidateQueries({ queryKey: ['projects'] })]),
  });
}

/** Starts a restore of one backup; poll the returned job with `useRestoreJob`. */
export function useRestoreBackup(projectName: string | null): UseMutationResult<RestoreJobView, Error, { id: number; request: RestoreRequest }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, request }) => api<RestoreJobView>(`/api/backups/${id}/restore`, { method: 'POST', body: request }),
    // The pre-restore backup shows up at once; the job's end refreshes again (see useRestoreJob).
    onSettled: () => refreshAfterRestore(qc, projectName),
  });
}

// ---- SQL Editor ----------------------------------------------------------------------------------------------

const sqlPath = (name: string, rest: string) => `/api/projects/${encodeURIComponent(name)}/sql/${rest}`;
const sqlKey = (name: string, part: 'schema' | 'saved' | 'history') => ['project', name, 'sql', part] as const;

/** The project's tables, views and columns. Read once per visit and on Refresh: it opens a session in the database. */
export function useSqlSchema(name: string, enabled = true): UseQueryResult<SqlSchema> {
  return useQuery({
    queryKey: sqlKey(name, 'schema'),
    enabled,
    queryFn: ({ signal }) => api<SqlSchema>(sqlPath(name, 'schema'), { signal }),
    staleTime: 60_000,
    retry: false,
  });
}

export function useSavedQueries(name: string): UseQueryResult<SavedQuery[]> {
  return useQuery({ queryKey: sqlKey(name, 'saved'), queryFn: ({ signal }) => api<SavedQuery[]>(sqlPath(name, 'saved'), { signal }) });
}

/** Past runs, newest first; each next page continues before `nextBefore`. */
export function useSqlHistory(name: string): UseInfiniteQueryResult<InfiniteData<SqlHistoryPage, number | null>> {
  return useInfiniteQuery({
    queryKey: sqlKey(name, 'history'),
    initialPageParam: null as number | null,
    queryFn: ({ pageParam, signal }) => api<SqlHistoryPage>(sqlPath(name, pageParam === null ? 'history' : `history?before=${pageParam}`), { signal }),
    getNextPageParam: (last) => last.nextBefore,
  });
}

/** After a run: its history row, and the tables it may have changed. */
export function refreshAfterSqlRun(qc: QueryClient, name: string, changed: boolean): void {
  void qc.invalidateQueries({ queryKey: sqlKey(name, 'history') });
  if (changed) void qc.invalidateQueries({ queryKey: sqlKey(name, 'schema') });
}

/** Runs a query. A guarded one rejects with 409 `needs_confirmation`, whose `body.guard` says what it would remove. */
export function runSql(name: string, request: SqlRunRequest, signal?: AbortSignal): Promise<SqlRunResult> {
  return api<SqlRunResult>(sqlPath(name, 'run'), { method: 'POST', body: request, signal });
}

export function cancelSql(name: string, runId: string): Promise<void> {
  return api<void>(sqlPath(name, 'cancel'), { method: 'POST', body: { runId } });
}

export function explainSql(name: string, sql: string): Promise<SqlExplainResult> {
  return api<SqlExplainResult>(sqlPath(name, 'explain'), { method: 'POST', body: { sql } });
}

export function exportSql(name: string, sql: string, format: 'csv' | 'json'): Promise<{ blob: Blob; filename: string }> {
  return apiDownload(sqlPath(name, 'export'), { sql, format });
}

export function useCreateSavedQuery(name: string): UseMutationResult<SavedQuery, Error, { name: string; sql: string }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body) => api<SavedQuery>(sqlPath(name, 'saved'), { method: 'POST', body }),
    onSuccess: () => qc.invalidateQueries({ queryKey: sqlKey(name, 'saved') }),
  });
}

export function useUpdateSavedQuery(name: string): UseMutationResult<SavedQuery, Error, { id: number; name?: string; sql?: string }> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ id, ...patch }) => api<SavedQuery>(sqlPath(name, `saved/${id}`), { method: 'PATCH', body: patch }),
    onSuccess: () => qc.invalidateQueries({ queryKey: sqlKey(name, 'saved') }),
  });
}

export function useDeleteSavedQuery(name: string): UseMutationResult<void, Error, number> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id) => api<void>(sqlPath(name, `saved/${id}`), { method: 'DELETE' }),
    onSuccess: () => qc.invalidateQueries({ queryKey: sqlKey(name, 'saved') }),
  });
}

// ---- Tables --------------------------------------------------------------------------------------------------

/** One page of a table. While the next page or order loads, the one before stays; another table starts empty. */
export function useTableRows(name: string, request: TableRowsRequest): UseQueryResult<TableRowsResult> {
  const table = ['project', name, 'rows', request.schema, request.name] as const;
  return useQuery({
    queryKey: [...table, request],
    queryFn: ({ signal }) => api<TableRowsResult>(`/api/projects/${encodeURIComponent(name)}/tables/rows`, { method: 'POST', body: request, signal }),
    placeholderData: (before, query) => (table.every((part, i) => query?.queryKey[i] === part) ? before : undefined),
    // Rows can be personal data: they don't stay in memory long, and they are only read again when asked.
    gcTime: 60_000,
    refetchOnWindowFocus: false,
    retry: false,
  });
}

// ---- Monitoring ----------------------------------------------------------------------------------------------

const projectPath = (name: string, rest: string) => `/api/projects/${encodeURIComponent(name)}/${rest}`;

export function useProjectMonitoring(name: string): UseQueryResult<ProjectMonitoring> {
  return useQuery({
    queryKey: ['project', name, 'monitoring'],
    queryFn: ({ signal }) => api<ProjectMonitoring>(projectPath(name, 'monitoring'), { background: true, signal }),
    refetchInterval: 60_000,
  });
}

/** What the database is running now. */
export function useRunningQueries(name: string): UseQueryResult<RunningQuery[]> {
  return useQuery({
    queryKey: ['project', name, 'queries'],
    queryFn: ({ signal }) => api<RunningQuery[]>(projectPath(name, 'queries'), { background: true, signal }),
    refetchInterval: 4_000,
    retry: false,
  });
}

export function useCancelQuery(name: string): UseMutationResult<void, Error, RunningQuery> {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: ({ pid, startedAt }) => api<void>(projectPath(name, 'queries/cancel'), { method: 'POST', body: { pid, startedAt } }),
    onSettled: () => qc.invalidateQueries({ queryKey: ['project', name, 'queries'] }),
  });
}
