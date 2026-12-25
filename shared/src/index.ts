export type SetupState = 'needed' | 'in-progress' | 'done';
/** `email`: what the admin signs in with (a username, on an install from before emails). `twoFactor`: whether login asks for a code. */
export interface SessionInfo { setupState: SetupState; authenticated: boolean; email: string | null; twoFactor: boolean; csrfToken: string | null }
export interface SetupStartRequest { setupToken: string; email: string; password: string }
export interface SetupStartResponse { totpUri: string; totpSecret: string; qrSvg: string }
export interface SetupVerifyResponse { recoveryCodes: string[] }
export interface RecoveryKit { secretKey: string; generatedFor: string }
/** `code`: left out at first; the server asks for it (`codeNeeded`) when the password is right and two-factor authentication is on. */
export interface LoginRequest { email: string; password: string; code?: string }
export type LoginResponse = CsrfResponse | { codeNeeded: true }
export interface CsrfResponse { csrfToken: string }
export type ServerStatus = 'online' | 'offline' | 'version-mismatch' | 'disabled';
export interface ServerView {
  id: number; name: string; kind: 'managed' | 'connected'; majorVersion: number; isPrimary: boolean;
  host: string; port: number; status: ServerStatus; statusDetail: string | null;
  versionString: string | null; uptimeSeconds: number | null; connections: number | null;
  maxConnections: number | null; sharedBuffers: string | null; lastCheckedAt: string | null;
  projectCount: number; publishedPort: number | null;
}
export interface VpsStats { cpuPercent: number | null; memTotalBytes: number | null; memUsedBytes: number | null; diskTotalBytes: number | null; diskUsedBytes: number | null; sampledAt: string }
export interface ApiErrorBody { error: string; message: string }
export type ProjectHealth = 'healthy' | 'warning' | 'unreachable';
export interface ProjectDefaults { majorVersion: number; connectionLimit: number; backupsEnabled: boolean; internetAccess: boolean; editorTimeoutSeconds: number }
export interface VersionOption { majorVersion: number; serverName: string; status: ServerStatus; projectCount: number; tag: 'recommended' | 'newest' | null }
export interface NewProjectOptions { versions: VersionOption[]; defaults: ProjectDefaults }
export interface CreateProjectRequest { name: string; majorVersion: number; backupsEnabled: boolean; internetAccess: boolean }
/** No password in here: the client adds it after an audited reveal (or from the create response). */
export interface ConnectionInfo {
  database: string; user: string;
  vps: { host: string; port: number };                 // basalt-pg<major>:5432
  elsewhere: { host: string; port: number } | null;    // null while internet access is off
}
export interface ProjectSummary {
  name: string; displayName: string; majorVersion: number; serverName: string;
  /** −1: no limit (adopted projects only). */
  sizeBytes: number | null; connections: number | null; connectionLimit: number;
  internetAccess: boolean; backupsEnabled: boolean; source: 'created' | 'adopted'; createdAt: string; health: ProjectHealth;
  lastBackup: { at: string; status: BackupStatus } | null; nextBackupAt: string | null;
}
export interface ProjectDetail extends ProjectSummary {
  dbName: string; roleName: string; retentionDays: number; editorTimeoutSeconds: number; connection: ConnectionInfo;
  /** Adopted projects: why Basalt won't change the login (null: it can), and whether its password was entered. */
  limitedReason: LimitedReason | null; passwordKnown: boolean;
}
export interface CreateProjectResponse { project: ProjectDetail; password: string }
export interface PasswordResponse { password: string }
export interface RevealPasswordRequest { via: 'show' | 'copy' }
export interface UpdateProjectRequest {
  displayName?: string; connectionLimit?: number; editorTimeoutSeconds?: number;
  internetAccess?: boolean; backupsEnabled?: boolean; retentionDays?: number;
}
export interface DeleteProjectRequest { confirmName: string; skipBackup?: boolean }
export interface TableSize { schema: string; name: string; totalBytes: number; rowEstimate: number | null }
export interface ProjectOverview {
  health: ProjectHealth; sizeBytes: number | null; connections: number | null; connectionLimit: number;
  tableCount: number | null; largestTables: TableSize[]; slowestQuery: { maxMs: number; since: string | null } | null;
  backups: BackupView[];   // the latest 3, newest first
}
export interface SettingsView { publicHost: string; publicHostIsDefault: boolean; defaults: ProjectDefaults }
export interface PublicHostRequest { publicHost: string | null }   // null = back to the dashboard's hostname
export interface AuditEntry { id: number; at: string; action: string; target: string | null; ip: string | null; detail: Record<string, unknown> | null }
export interface AuditPage { entries: AuditEntry[]; nextBefore: number | null }
export interface ChangePasswordRequest { currentPassword: string; newPassword: string }
export interface ReauthRequest { currentPassword: string }
export type TotpEnrolment = SetupStartResponse;
export interface TotpConfirmRequest { code: string }
export interface RecoveryCodesResponse { recoveryCodes: string[] }
/** The codes when this turned two-factor authentication on; null when it only replaced the authenticator. */
export interface TotpConfirmResponse { recoveryCodes: string[] | null }

export type BackupKind = 'scheduled' | 'manual' | 'pre-restore' | 'pre-delete' | 'meta';
export type BackupStatus = 'running' | 'succeeded' | 'failed';
export interface BackupView {
  id: number; projectName: string | null; projectDeleted: boolean; majorVersion: number; kind: BackupKind;
  status: BackupStatus; startedAt: string; finishedAt: string | null; sizeBytes: number | null; error: string | null;
  dbSizeBytes: number | null;   // the database's size when it was backed up; a restore needs room for it, not for the dump
  attempt: number; expiresAt: string | null; storage: 'vps' | 'cloud' | 'previous'; restorable: boolean; downloadable: boolean;
}
export interface BackupPage { entries: BackupView[]; nextBefore: number | null }
export interface ProjectBackupInfo {
  storage: 'vps' | 'cloud'; backupsEnabled: boolean; nightlyEnabled: boolean;   // the project's switch and the server's
  last: { at: string; status: BackupStatus; sizeBytes: number | null } | null;
  nextAt: string | null; storedCount: number; storedBytes: number;
  activeRestore: RestoreJobView | null;   // this project's running restore (as source of a replace or a restore into new), if any
}
export interface ProjectBackups { info: ProjectBackupInfo; entries: BackupView[] }
export type StorageMode = 'local' | 'r2' | 's3';
export interface RemoteStorageView {
  accountId: string | null; endpoint: string; region: string; bucket: string; prefix: string;
  accessKeyId: string; secretSet: boolean; forcePathStyle: boolean;
}
export interface BackupStorageView {
  mode: StorageMode;
  remote: RemoteStorageView | null;   // the saved cloud settings, kept while the mode is local
  local: { path: string; freeBytes: number | null; totalBytes: number | null; backupBytes: number };
}
export type BackupStorageRequest =    // a secret left out keeps the saved one; the first cloud save needs one
  | { mode: 'local' }
  | { mode: 'r2'; accountId: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey?: string }
  | { mode: 's3'; endpoint: string; region: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey?: string; forcePathStyle: boolean };
export interface StorageTestResult { ok: boolean; message: string }
export interface BackupSchedule { enabled: boolean; time: string; defaultRetentionDays: number; timeZone: string }   // timeZone is read-only
export interface BackupScheduleRequest { enabled: boolean; time: string; defaultRetentionDays: number }
export interface NightlySummary {
  slot: string | null; projectsTotal: number; projectsOk: number; metaOk: boolean | null; manifestOk: boolean | null;
  manifestAt: string | null; nextRunAt: string | null; firstBackupTonight: string[]; storage: 'vps' | 'cloud'; nightlyEnabled: boolean;
}
export interface RestoreRequest { mode: 'new' | 'replace'; targetMajor?: number; confirmName?: string }
export type RestoreStep = 'starting' | 'pre-backup' | 'creating' | 'loading' | 'checking' | 'swapping' | 'done';
export interface RestoreJobView {
  id: number; mode: 'new' | 'replace'; status: BackupStatus; step: RestoreStep; targetName: string;
  error: string | null; startedAt: string; finishedAt: string | null; preBackupId: number | null;
}

// ---- M4: SQL editor ----
export interface SqlColumn { name: string; type: string }
export interface SqlRowSet { statementIndex: number; columns: SqlColumn[]; rows: Array<Array<string | null>>; truncated: boolean; cellsCut: boolean }
export interface SqlStatementResult { index: number; offset: number; length: number; command: string | null; rowCount: number | null; durationMs: number }
export type SqlErrorKind = 'postgres' | 'read_only' | 'timeout' | 'cancelled' | 'login';
/** `position`: 0-based UTF-16 offset into the run text, when Postgres reported one. */
export interface SqlError { kind: SqlErrorKind; message: string; detail: string | null; hint: string | null; code: string | null; statementIndex: number | null; position: number | null }
export type SqlRunStatus = 'ok' | 'error' | 'cancelled' | 'timeout';
export interface SqlRunResult {
  status: SqlRunStatus; statements: SqlStatementResult[]; rows: SqlRowSet | null; error: SqlError | null;
  statementCount: number;   // in the text sent; `statements` holds only the ones that finished
  durationMs: number; notices: string[];
  /** Read & write only: changes this run made were undone (a failed all-or-nothing batch, or an unclosed BEGIN). */
  rolledBack: boolean;
  /** Exactly one plain SELECT: the server can export up to 100,000 rows of it. */
  exportable: boolean;
}
export interface SqlRunRequest { runId: string; sql: string; readOnly: boolean; confirmName?: string }
export type GuardKind = 'drop' | 'truncate' | 'delete_all' | 'update_all' | 'drop_column' | 'unreadable';
/** `statementIndex` is null only for `unreadable`; `estimate` null when unknown, 100,001 meaning "more than 100,000". */
export interface GuardHit { statementIndex: number | null; kind: GuardKind; text: string; target: string | null; objectType: string | null; estimate: number | null }
export interface GuardReport { hits: GuardHit[]; latestBackupAt: string | null }
export interface SqlExplainResult { plan: string[] | null; error: SqlError | null }
export interface SqlSchemaColumn { name: string; type: string; nullable: boolean; primaryKey: boolean }
export interface SqlSchemaTable { schema: string; name: string; kind: 'table' | 'partitioned' | 'view' | 'materialized' | 'foreign'; rowEstimate: number | null; columns: SqlSchemaColumn[] }
export interface SqlSchema { tables: SqlSchemaTable[]; truncated: boolean }
export interface SavedQuery { id: number; name: string; sql: string; createdAt: string; updatedAt: string }
export interface SqlHistoryEntry { id: number; sql: string; sqlTruncated: boolean; readOnly: boolean; status: SqlRunStatus; rowCount: number | null; durationMs: number; error: string | null; ranAt: string }
export interface SqlHistoryPage { entries: SqlHistoryEntry[]; nextBefore: number | null }

// ---- M5: existing servers ----
/** The login is a superuser, is the one Basalt itself uses on that server, or is used for other databases too. */
export type LimitedReason = 'superuser' | 'basalt_admin' | 'shared';
export interface ConnectServerRequest { name: string; host: string; port: number; user: string; password: string }
/** What is left out stays as it is. */
export type ChangeServerRequest = Partial<ConnectServerRequest>;
export interface ServerTestResult { ok: boolean; message: string; majorVersion: number | null }
export interface ConnectServerResponse { id: number }
export interface AdoptableDatabase {
  name: string; owner: string; ownerCanLogin: boolean; sizeBytes: number;
  /** The project it already is, if any. */
  project: string | null;
  suggestedName: string; limitedReason: LimitedReason | null;   // for the owner's login
  problem: string | null;   // why it can't be adopted
}
export interface AdoptableDatabases { databases: AdoptableDatabase[]; logins: string[] }
export interface AdoptRequest { dbName: string; name: string; roleName: string }
export interface EnterPasswordRequest { password: string }

// ---- Tables (M6) ---------------------------------------------------------------------------------------------

export type TableFilterOp = 'eq' | 'neq' | 'lt' | 'lte' | 'gt' | 'gte' | 'contains' | 'starts' | 'null' | 'notnull';
/** `value` is ignored by `null` and `notnull`. */
export interface TableFilter { column: string; op: TableFilterOp; value: string }
export interface TableSort { column: string; desc: boolean }
/** `page` counts from 1; every filter must match. */
export interface TableRowsRequest { schema: string; name: string; page: number; sort: TableSort | null; filters: TableFilter[] }
export interface TableColumn { name: string; type: string; primaryKey: boolean }
export interface TableRowsResult {
  columns: TableColumn[]; rows: Array<Array<string | null>>;
  /** A value was longer than the page shows. */
  cellsCut: boolean;
  hasMore: boolean;
  /** There are more rows, but no further page: use a filter. */
  atLimit: boolean;
  /** The primary key, which rows are ordered by after the chosen column. Empty: the order isn't fixed. */
  keyColumns: string[];
}

// ---- Monitoring (M6) -----------------------------------------------------------------------------------------

/** Five minutes of samples, from `at`. Minutes nothing could be sampled in have no point. */
export interface ConnectionPoint { at: string; average: number; highest: number }
/** `day`: YYYY-MM-DD, UTC. */
export interface SizePoint { day: string; bytes: number }
export interface SlowQuery { query: string; calls: number; meanMs: number; maxMs: number; rows: number }
export interface ProjectMonitoring {
  /** False: the server can't be asked now; what was recorded still shows. */
  reachable: boolean;
  connections: number | null;
  /** −1: no limit. */
  connectionLimit: number;
  sizeBytes: number | null;
  /** The last 24 hours. */
  connectionPoints: ConnectionPoint[];
  /** The last 30 days. */
  sizePoints: SizePoint[];
  /** 0–1; null before the database has read anything. */
  cacheHitRatio: number | null;
  /** The top 10 by mean time; null when the server doesn't keep them. */
  slowQueries: SlowQuery[] | null;
}
export type RunningQueryState = 'running' | 'waiting' | 'open-transaction';
/** `startedAt` with `pid` names this one query (seconds since 1970, as text). */
export interface RunningQuery { pid: number; startedAt: string; role: string; application: string; durationMs: number; query: string; state: RunningQueryState }
export interface CancelQueryRequest { pid: number; startedAt: string }
