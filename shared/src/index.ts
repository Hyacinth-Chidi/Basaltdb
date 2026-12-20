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
}
export interface VpsStats { cpuPercent: number | null; memTotalBytes: number | null; memUsedBytes: number | null; diskTotalBytes: number | null; diskUsedBytes: number | null; sampledAt: string }
export interface ApiErrorBody { error: string; message: string }
