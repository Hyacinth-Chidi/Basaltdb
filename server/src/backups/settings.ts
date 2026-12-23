import type pg from 'pg';
import type { BackupSchedule, BackupStorageRequest, BackupStorageView, RemoteStorageView } from '@basalt/shared';
import { open, seal } from '../crypto/secretbox.js';
import { AppError } from '../errors.js';

const STORAGE_KEY = 'backup_storage';
const SCHEDULE_KEY = 'backup_schedule';

export interface RemoteConfig {
  endpoint: string; region: string; bucket: string; prefix: string; accessKeyId: string; secretAccessKey: string; forcePathStyle: boolean;
}
export type StorageConfig = { mode: 'local' } | { mode: 'r2' | 's3'; accountId: string | null; remote: RemoteConfig };

export type ScheduleSettings = Pick<BackupSchedule, 'enabled' | 'time' | 'defaultRetentionDays'>;
const DEFAULT_SCHEDULE: ScheduleSettings = { enabled: true, time: '03:00', defaultRetentionDays: 14 };

export function r2Endpoint(accountId: string): string {
  return `https://${accountId}.r2.cloudflarestorage.com`;
}

/** What is stored: the whole setting as one JSON value; the secret is base64 of the sealed bytes. */
interface StoredStorage {
  mode: 'local' | 'r2' | 's3';
  remote?: {
    kind: 'r2' | 's3'; accountId: string | null; endpoint: string; region: string; bucket: string; prefix: string;
    accessKeyId: string; secretSealed: string; forcePathStyle: boolean;
  };
}

export class BackupSettings {
  constructor(private readonly meta: pg.Pool, private readonly key: Buffer) {}

  private async get(key: string): Promise<unknown> {
    const { rows } = await this.meta.query<{ value: unknown }>('select value from setting where key = $1', [key]);
    return rows[0]?.value;
  }

  private async put(key: string, value: unknown): Promise<void> {
    await this.meta.query(
      'insert into setting (key, value) values ($1, $2) on conflict (key) do update set value = excluded.value',
      [key, JSON.stringify(value)],
    );
  }

  private async stored(): Promise<StoredStorage> {
    const v = await this.get(STORAGE_KEY);
    return v ? (v as StoredStorage) : { mode: 'local' };
  }

  async getStorage(): Promise<StorageConfig> {
    const s = await this.stored();
    if (s.mode === 'local' || !s.remote) return { mode: 'local' };
    return { mode: s.mode, accountId: s.remote.accountId, remote: this.opened(s.remote) };
  }

  /** The saved cloud settings with their secret, kept while the mode is local; null if none (or no secret) was saved. */
  async savedRemote(): Promise<{ accountId: string | null; remote: RemoteConfig } | null> {
    const r = (await this.stored()).remote;
    return r && r.secretSealed !== '' ? { accountId: r.accountId, remote: this.opened(r) } : null;
  }

  private opened(r: NonNullable<StoredStorage['remote']>): RemoteConfig {
    return {
      endpoint: r.endpoint, region: r.region, bucket: r.bucket, prefix: r.prefix, accessKeyId: r.accessKeyId,
      secretAccessKey: open(this.key, Buffer.from(r.secretSealed, 'base64')), forcePathStyle: r.forcePathStyle,
    };
  }

  /** The saved cloud settings (even while the mode is local), without the secret. */
  async getStorageView(local: BackupStorageView['local']): Promise<BackupStorageView> {
    const s = await this.stored();
    const r = s.remote;
    const remote: RemoteStorageView | null = r
      ? {
        accountId: r.accountId, endpoint: r.endpoint, region: r.region, bucket: r.bucket, prefix: r.prefix,
        accessKeyId: r.accessKeyId, secretSet: r.secretSealed !== '', forcePathStyle: r.forcePathStyle,
      }
      : null;
    return { mode: s.mode, remote, local };
  }

  /** Doesn't test the storage; the route does. */
  async setStorage(req: BackupStorageRequest): Promise<void> {
    const current = await this.stored();
    if (req.mode === 'local') {
      await this.put(STORAGE_KEY, { ...current, mode: 'local' } satisfies StoredStorage);
      return;
    }
    let secretSealed: string;
    if (req.secretAccessKey !== undefined && req.secretAccessKey !== '') {
      secretSealed = seal(this.key, req.secretAccessKey).toString('base64');
    } else if (current.remote?.secretSealed) {
      secretSealed = current.remote.secretSealed;
    } else {
      throw new AppError(400, 'invalid_request', 'Enter the secret access key.');
    }
    const remote: NonNullable<StoredStorage['remote']> = req.mode === 'r2'
      ? {
        kind: 'r2', accountId: req.accountId, endpoint: r2Endpoint(req.accountId), region: 'auto', bucket: req.bucket,
        prefix: req.prefix, accessKeyId: req.accessKeyId, secretSealed, forcePathStyle: true,
      }
      : {
        kind: 's3', accountId: null, endpoint: req.endpoint.replace(/\/+$/, ''), region: req.region, bucket: req.bucket,
        prefix: req.prefix, accessKeyId: req.accessKeyId, secretSealed, forcePathStyle: req.forcePathStyle,
      };
    await this.put(STORAGE_KEY, { mode: req.mode, remote } satisfies StoredStorage);
  }

  /**
   * Disaster recovery (ruling R26): the cloud storage restore-from-storage was given, which has just read the bucket,
   * becomes the whole storage setting, its secret sealed with this key; `accountId` set means Cloudflare R2. Returns
   * the location saved before (none when there was no cloud storage), so a move can be reported.
   */
  async replaceRemote(
    accountId: string | null, r: RemoteConfig,
  ): Promise<{ accountId: string | null; endpoint: string; bucket: string; prefix: string } | null> {
    const before = (await this.stored()).remote;
    const kind = accountId === null ? 's3' : 'r2';
    await this.put(STORAGE_KEY, {
      mode: kind,
      remote: {
        kind, accountId, endpoint: r.endpoint.replace(/\/+$/, ''), region: r.region, bucket: r.bucket, prefix: r.prefix,
        accessKeyId: r.accessKeyId, secretSealed: seal(this.key, r.secretAccessKey).toString('base64'), forcePathStyle: r.forcePathStyle,
      },
    } satisfies StoredStorage);
    return before ? { accountId: before.accountId, endpoint: before.endpoint, bucket: before.bucket, prefix: before.prefix } : null;
  }

  async getSchedule(): Promise<ScheduleSettings> {
    const v = await this.get(SCHEDULE_KEY);
    return { ...DEFAULT_SCHEDULE, ...(v as Partial<ScheduleSettings> | undefined) };
  }

  async setSchedule(s: ScheduleSettings): Promise<void> {
    await this.put(SCHEDULE_KEY, { enabled: s.enabled, time: s.time, defaultRetentionDays: s.defaultRetentionDays });
  }
}
