export type SetupState = 'needed' | 'in-progress' | 'done';
export interface SessionInfo { setupState: SetupState; authenticated: boolean; username: string | null; csrfToken: string | null }
export interface SetupStartRequest { setupToken: string; username: string; password: string }
export interface SetupStartResponse { totpUri: string; totpSecret: string; qrSvg: string }
export interface SetupVerifyResponse { recoveryCodes: string[] }
export interface RecoveryKit { secretKey: string; generatedFor: string }
export interface LoginRequest { username: string; password: string; code: string }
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
  sizeBytes: number | null; connections: number | null; connectionLimit: number;
  internetAccess: boolean; backupsEnabled: boolean; source: 'created' | 'adopted'; createdAt: string; health: ProjectHealth;
  lastBackup: { at: string; status: BackupStatus } | null; nextBackupAt: string | null;
}
export interface ProjectDetail extends ProjectSummary {
  dbName: string; roleName: string; retentionDays: number; editorTimeoutSeconds: number; connection: ConnectionInfo;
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

export type BackupKind = 'scheduled' | 'manual' | 'pre-restore' | 'pre-delete' | 'meta';
export type BackupStatus = 'running' | 'succeeded' | 'failed';
export interface BackupView {
  id: number; projectName: string | null; projectDeleted: boolean; majorVersion: number; kind: BackupKind;
  status: BackupStatus; startedAt: string; finishedAt: string | null; sizeBytes: number | null; error: string | null;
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
