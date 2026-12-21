import type pg from 'pg';
import type { ProjectDefaults } from '@basalt/shared';

const DEFAULTS_KEY = 'project_defaults';
const PUBLIC_HOST_KEY = 'public_host';

const FALLBACK_DEFAULTS: ProjectDefaults = {
  majorVersion: 18, connectionLimit: 40, backupsEnabled: true, internetAccess: false, editorTimeoutSeconds: 60,
};

export class SettingsRepo {
  constructor(private readonly meta: pg.Pool) {}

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

  async getDefaults(): Promise<ProjectDefaults> {
    const stored = await this.get(DEFAULTS_KEY);
    return stored === undefined ? { ...FALLBACK_DEFAULTS } : { ...FALLBACK_DEFAULTS, ...(stored as Partial<ProjectDefaults>) };
  }

  async setDefaults(d: ProjectDefaults): Promise<void> {
    await this.put(DEFAULTS_KEY, d);
  }

  async getPublicHost(): Promise<string | null> {
    const v = await this.get(PUBLIC_HOST_KEY);
    return typeof v === 'string' ? v : null;
  }

  async setPublicHost(host: string | null): Promise<void> {
    if (host === null) await this.meta.query('delete from setting where key = $1', [PUBLIC_HOST_KEY]);
    else await this.put(PUBLIC_HOST_KEY, host);
  }
}
