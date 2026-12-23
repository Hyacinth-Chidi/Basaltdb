import type pg from 'pg';
import { AppError } from '../errors.js';
import { open, seal } from '../crypto/secretbox.js';

export type ProjectStatus = 'creating' | 'ready' | 'deleting';

export interface ProjectRow {
  id: number; name: string; displayName: string; serverId: number; majorVersion: number; serverName: string;
  dbName: string; roleName: string; internetAccess: boolean; backupsEnabled: boolean; retentionDays: number;
  connectionLimit: number; editorTimeoutSeconds: number; source: 'created' | 'adopted'; status: ProjectStatus; createdAt: Date;
}

export interface NewProject {
  name: string; displayName: string; serverId: number; dbName: string; roleName: string;
  internetAccess: boolean; backupsEnabled: boolean; connectionLimit: number; editorTimeoutSeconds: number; retentionDays: number;
}

export interface ProjectPatch {
  displayName?: string; connectionLimit?: number; editorTimeoutSeconds?: number;
  internetAccess?: boolean; backupsEnabled?: boolean; retentionDays?: number;
}

const PATCH_COLUMNS: Record<keyof ProjectPatch, string> = {
  displayName: 'display_name', connectionLimit: 'connection_limit', editorTimeoutSeconds: 'editor_timeout_seconds',
  internetAccess: 'internet_access', backupsEnabled: 'backups_enabled', retentionDays: 'retention_days',
};

const SELECT = `
  select p.id, p.name, p.display_name, p.server_id, s.major_version, s.name as server_name, p.db_name, p.role_name,
         p.internet_access, p.backups_enabled, p.retention_days, p.connection_limit, p.editor_timeout_seconds,
         p.source, p.status, p.created_at
  from project p join server s on s.id = p.server_id`;

interface Raw {
  id: number; name: string; display_name: string; server_id: number; major_version: number; server_name: string;
  db_name: string; role_name: string; internet_access: boolean; backups_enabled: boolean; retention_days: number;
  connection_limit: number; editor_timeout_seconds: number; source: 'created' | 'adopted'; status: ProjectStatus; created_at: Date;
}

const toRow = (r: Raw): ProjectRow => ({
  id: r.id, name: r.name, displayName: r.display_name, serverId: r.server_id, majorVersion: r.major_version,
  serverName: r.server_name, dbName: r.db_name, roleName: r.role_name, internetAccess: r.internet_access,
  backupsEnabled: r.backups_enabled, retentionDays: r.retention_days, connectionLimit: r.connection_limit,
  editorTimeoutSeconds: r.editor_timeout_seconds, source: r.source, status: r.status, createdAt: r.created_at,
});

export class ProjectRepo {
  constructor(private readonly meta: pg.Pool, private readonly key: Buffer) {}

  async listReady(): Promise<ProjectRow[]> {
    const { rows } = await this.meta.query<Raw>(`${SELECT} where p.status = 'ready' order by p.created_at desc, p.id desc`);
    return rows.map(toRow);
  }

  async getReady(name: string): Promise<ProjectRow | null> {
    const { rows } = await this.meta.query<Raw>(`${SELECT} where p.status = 'ready' and p.name = $1`, [name]);
    return rows[0] ? toRow(rows[0]) : null;
  }

  /** The project with this id, whatever its status, or null. */
  async get(id: number): Promise<ProjectRow | null> {
    const { rows } = await this.meta.query<Raw>(`${SELECT} where p.id = $1`, [id]);
    return rows[0] ? toRow(rows[0]) : null;
  }

  private async getById(id: number): Promise<ProjectRow> {
    const row = await this.get(id);
    if (!row) throw new AppError(404, 'not_found', 'No such project.');
    return row;
  }

  async insertCreating(i: NewProject): Promise<ProjectRow> {
    let id: number;
    try {
      const { rows } = await this.meta.query<{ id: number }>(
        `insert into project (name, display_name, server_id, db_name, role_name, internet_access, backups_enabled,
                              connection_limit, editor_timeout_seconds, retention_days, status)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'creating') returning id`,
        [i.name, i.displayName, i.serverId, i.dbName, i.roleName, i.internetAccess, i.backupsEnabled, i.connectionLimit, i.editorTimeoutSeconds, i.retentionDays],
      );
      id = rows[0]!.id;
    } catch (e) {
      if ((e as { code?: string }).code === '23505') {
        throw new AppError(409, 'name_taken', `A project named “${i.name}” already exists.`);
      }
      throw e;
    }
    return this.getById(id);
  }

  async markReady(id: number, password: string): Promise<void> {
    await this.meta.query("update project set password_enc = $2, status = 'ready' where id = $1", [id, seal(this.key, password)]);
  }

  async setPassword(id: number, password: string): Promise<void> {
    await this.meta.query('update project set password_enc = $2 where id = $1', [id, seal(this.key, password)]);
  }

  async getPassword(id: number): Promise<string | null> {
    const { rows } = await this.meta.query<{ password_enc: Buffer | null }>('select password_enc from project where id = $1', [id]);
    const sealed = rows[0]?.password_enc;
    return sealed ? open(this.key, sealed) : null;
  }

  async update(id: number, patch: ProjectPatch): Promise<ProjectRow> {
    const sets: string[] = [];
    const values: unknown[] = [id];
    for (const k of Object.keys(PATCH_COLUMNS) as Array<keyof ProjectPatch>) {
      if (patch[k] === undefined) continue;
      values.push(patch[k]);
      sets.push(`${PATCH_COLUMNS[k]} = $${values.length}`);
    }
    if (sets.length > 0) await this.meta.query(`update project set ${sets.join(', ')} where id = $1`, values);
    return this.getById(id);
  }

  async setStatus(id: number, status: ProjectStatus): Promise<void> {
    await this.meta.query('update project set status = $2 where id = $1', [id, status]);
  }

  async delete(id: number): Promise<void> {
    await this.meta.query('delete from project where id = $1', [id]);
  }

  /** Rows a crash left half-made or half-deleted. */
  async listInterrupted(): Promise<ProjectRow[]> {
    const { rows } = await this.meta.query<Raw>(`${SELECT} where p.status in ('creating', 'deleting') order by p.id`);
    return rows.map(toRow);
  }

  async internetProjects(major: number): Promise<Array<{ dbName: string; roleName: string }>> {
    const { rows } = await this.meta.query<{ db_name: string; role_name: string }>(
      `select p.db_name, p.role_name from project p join server s on s.id = p.server_id
       where p.status = 'ready' and p.internet_access and s.kind = 'managed' and s.major_version = $1
       order by p.db_name`,
      [major],
    );
    return rows.map((r) => ({ dbName: r.db_name, roleName: r.role_name }));
  }

  async countByServer(): Promise<Map<number, number>> {
    const { rows } = await this.meta.query<{ server_id: number; n: string }>(
      "select server_id, count(*) as n from project where status = 'ready' group by server_id",
    );
    return new Map(rows.map((r) => [r.server_id, Number(r.n)]));
  }
}
